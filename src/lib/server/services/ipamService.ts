import { z } from 'zod';
import { isIPv4 } from 'node:net';
import {
	NetworkDeviceType,
	type NetworkAllocation,
	type NetworkSubnet,
	type Prisma
} from '@prisma/client';
import { prisma } from '$lib/server/db';
import { assertCan } from '$lib/server/policy';
import { runInTx, writeAuditLog, type DbTx } from '$lib/server/audit';
import { lockSubnets } from '$lib/server/locks';
import { paginationQuerySchema } from '$lib/shared/schemas/master';
import { lockAdmin } from './cmdbService';
import {
	type Actor,
	ref,
	label,
	flag,
	paged,
	conflict,
	missing,
	invalid,
	lockActiveAsset
} from './inventory';

const numberOf = (ip: string) => ip.split('.').reduce((a, b) => a * 256 + Number(b), 0);
const addressOf = (value: number) =>
	[24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join('.');
function range(cidr: string) {
	const [address, bits] = cidr.split('/');
	const network = numberOf(address),
		size = 2 ** (32 - Number(bits));
	return { network, size, first: network + 1, last: network + size - 2 };
}
function validCidr(value: string) {
	if (!/^\d+\.\d+\.\d+\.\d+\/(?:[89]|[12]\d|30)$/.test(value) || !isIPv4(value.split('/')[0]))
		return false;
	const { network, size } = range(value);
	return network % size === 0;
}
function checkHost(cidr: string, ip: string) {
	const { first, last } = range(cidr);
	if (numberOf(ip) < first || numberOf(ip) > last)
		invalid('Pilih alamat host di dalam subnet, selain network dan broadcast.');
}
const ipv4 = z.string().refine(isIPv4, 'Gunakan IPv4 kanonis tanpa mask.');
const vlan = z.number().int().min(1).max(4094);
const subnet = z
	.object({
		name: label,
		cidr: z.string().refine(validCidr, 'Gunakan alamat jaringan IPv4 kanonis /8 hingga /30.'),
		gateway: ipv4.nullish(),
		vlanId: vlan.nullish(),
		isActive: z.boolean().optional()
	})
	.strict();
const device = z.nativeEnum(NetworkDeviceType);
const allocation = z
	.object({
		subnetId: z.string().uuid(),
		ipAddress: ipv4,
		deviceType: device,
		label,
		assetId: ref,
		locationId: ref,
		portNote: label.nullish(),
		ssid: label.max(32).nullish(),
		nvrRef: label.nullish(),
		channel: z.number().int().positive().max(2147483647).nullish()
	})
	.strict();
const filters = paginationQuerySchema.extend({
	search: label.optional(),
	vlanId: z.coerce.number().pipe(vlan).optional(),
	isActive: flag
});
const allocationFilters = filters.extend({
	subnetId: z.string().uuid().optional(),
	locationId: z.string().uuid().optional(),
	assetId: z.string().uuid().optional(),
	deviceType: device.optional(),
	released: flag,
	ipAddress: label.optional()
});
function subnetDto(s: NetworkSubnet) {
	return {
		id: s.id,
		name: s.name,
		cidr: s.cidr,
		gateway: s.gateway,
		vlanId: s.vlanId,
		isActive: s.isActive
	};
}
function allocationDto(a: NetworkAllocation) {
	const {
		id,
		subnetId,
		ipAddress,
		deviceType,
		label,
		assetId,
		locationId,
		portNote,
		ssid,
		nvrRef,
		channel,
		createdAt,
		releasedAt
	} = a;
	return {
		id,
		subnetId,
		ipAddress,
		deviceType,
		label,
		assetId,
		locationId,
		portNote,
		ssid,
		nvrRef,
		channel,
		createdAt,
		releasedAt
	};
}
export async function listSubnets(actor: Actor, query: unknown = {}) {
	assertCan(actor, 'ipam:read');
	const q = filters.parse(query);
	const term = { contains: q.search, mode: 'insensitive' as const };
	const where = {
		isActive: q.isActive,
		vlanId: q.vlanId,
		...(q.search ? { OR: [{ name: term }, { cidr: term }] } : {})
	};
	const [rows, total] = await Promise.all([
		prisma.networkSubnet.findMany({
			where,
			orderBy: { cidr: 'asc' },
			skip: (q.page - 1) * q.pageSize,
			take: q.pageSize
		}),
		prisma.networkSubnet.count({ where })
	]);
	return paged(rows.map(subnetDto), total, q);
}
export async function saveSubnet(actor: Actor, id: string | null, body: unknown, ip?: string) {
	assertCan(actor, 'ipam:manage');
	try {
		return await runInTx(undefined, async (tx) => {
			await lockAdmin(tx, actor.id);
			if (id) await lockSubnets(tx, [id]);
			const old = id ? ((await tx.networkSubnet.findUnique({ where: { id } })) ?? missing()) : null;
			const input = old ? subnet.partial().parse(body) : subnet.parse(body);
			const data = subnet.parse({ ...(old ? subnet.strip().parse(old) : {}), ...input });
			if (old && data.cidr !== old.cidr) invalid('CIDR tidak dapat diubah.');
			if (data.gateway) checkHost(data.cidr, data.gateway);
			if (
				id &&
				(!data.isActive || data.gateway) &&
				(await tx.networkAllocation.count({
					where: {
						subnetId: id,
						releasedAt: null,
						ipAddress: data.isActive ? data.gateway! : undefined
					}
				}))
			)
				conflict('Subnet atau gateway sedang dipakai.');
			if (data.isActive !== false) {
				const overlaps = await tx.$queryRaw<
					{ id: string }[]
				>`SELECT id FROM "NetworkSubnet" WHERE "isActive" AND id <> ${id ?? ''} AND cidr::inet && ${data.cidr}::inet LIMIT 1`;
				if (overlaps.length) conflict('Rentang bertumpang tindih dengan subnet aktif.');
			}
			const row = id
				? await tx.networkSubnet.update({ where: { id }, data })
				: await tx.networkSubnet.create({ data });
			await writeAuditLog(tx, {
				actorId: actor.id,
				action: id ? 'SUBNET_UPDATED' : 'SUBNET_CREATED',
				entityType: 'NetworkSubnet',
				entityId: row.id,
				before: old ? subnetDto(old) : null,
				after: subnetDto(row),
				ip
			});
			return { subnet: subnetDto(row) };
		});
	} catch (e) {
		if (e instanceof Error && /23P01|subnet_no_overlap|Subnet or gateway in use/.test(e.message))
			conflict('Subnet atau gateway sudah digunakan.');
		throw e;
	}
}
export async function freeIps(actor: Actor, id: string, query: unknown = {}) {
	assertCan(actor, 'ipam:read');
	const { limit } = z
		.object({ limit: z.coerce.number().int().min(1).max(100).default(20) })
		.parse(query);
	const parent = (await prisma.networkSubnet.findUnique({ where: { id } })) ?? missing();
	if (!parent.isActive) conflict('Subnet nonaktif.');
	const { first, last } = range(parent.cidr);
	const gateway = parent.gateway ? numberOf(parent.gateway) : null;
	const items: string[] = [];
	let next = first;
	// Baca hanya reservasi aktif dalam potongan terurut. Berhenti segera saat cukup celah.
	while (next <= last && items.length < limit) {
		const batch = await prisma.$queryRaw<
			{ ipAddress: string }[]
		>`SELECT "ipAddress" FROM "NetworkAllocation" WHERE "subnetId"=${id} AND "releasedAt" IS NULL AND "ipAddress"::inet >= ${addressOf(next)}::inet ORDER BY "ipAddress"::inet LIMIT 256`;
		const used = batch.map((r) => numberOf(r.ipAddress));
		if (batch.length < 256) used.push(last + 1);
		for (const boundary of used) {
			while (next < boundary && items.length < limit) {
				if (next !== gateway) items.push(addressOf(next));
				next++;
			}
			if (items.length === limit) break;
			next = boundary + 1;
		}
	}
	return { items };
}

export async function listAllocations(actor: Actor, query: unknown = {}) {
	assertCan(actor, 'ipam:read');
	const q = allocationFilters.parse(query);
	const term = { contains: q.search, mode: 'insensitive' as const };
	const where: Prisma.NetworkAllocationWhereInput = {
		subnetId: q.subnetId,
		assetId: q.assetId,
		locationId: q.locationId,
		deviceType: q.deviceType,
		ipAddress: q.ipAddress ? { contains: q.ipAddress } : undefined,
		subnet: { vlanId: q.vlanId, isActive: q.isActive },
		releasedAt: q.released ? { not: null } : null,
		...(q.search
			? {
					OR: [
						{ label: term },
						{ ipAddress: term },
						{ subnet: { name: term } },
						{ subnet: { cidr: term } }
					]
				}
			: {})
	};
	const [rows, total] = await Promise.all([
		prisma.networkAllocation.findMany({
			where,
			include: {
				subnet: true,
				location: { select: { name: true } },
				asset: { select: { code: true } }
			},
			orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
			skip: (q.page - 1) * q.pageSize,
			take: q.pageSize
		}),
		prisma.networkAllocation.count({ where })
	]);
	return paged(
		rows.map((r) => ({
			...allocationDto(r),
			subnet: subnetDto(r.subnet),
			locationName: r.location?.name,
			assetCode: r.asset?.code
		})),
		total,
		q
	);
}
export async function getAllocation(actor: Actor, id: string) {
	assertCan(actor, 'ipam:read');
	return {
		allocation: allocationDto(
			(await prisma.networkAllocation.findUnique({ where: { id } })) ?? missing()
		)
	};
}
async function releaseRow(tx: DbTx, old: NetworkAllocation, actorId: string, ip?: string) {
	const row = await tx.networkAllocation.update({
		where: { id: old.id, releasedAt: null },
		data: { releasedAt: new Date() }
	});
	await writeAuditLog(tx, {
		actorId,
		action: 'IP_RELEASED',
		entityType: 'NetworkAllocation',
		entityId: row.id,
		after: { ipAddress: row.ipAddress, releasedAt: row.releasedAt!.toISOString() },
		ip
	});
	return { allocation: allocationDto(row) };
}
export async function saveAllocation(
	actor: Actor,
	id: string | null,
	body: unknown,
	release = false,
	ip?: string
) {
	assertCan(actor, 'ipam:manage');
	const input = release ? {} : allocation.partial().parse(body);
	try {
		return await runInTx(undefined, async (tx) => {
			await lockAdmin(tx, actor.id);
			const prior = id
				? ((await tx.networkAllocation.findUnique({ where: { id }, select: { subnetId: true } })) ??
					missing())
				: null;
			await lockSubnets(tx, [prior?.subnetId ?? '', input.subnetId ?? '']);
			const old = id
				? ((await tx.networkAllocation.findUnique({ where: { id } })) ?? missing())
				: null;
			if (old?.releasedAt || old?.subnetId !== prior?.subnetId)
				conflict('Alamat sudah dilepas. Muat ulang daftar.');
			if (old && release) return releaseRow(tx, old, actor.id, ip);
			const data = allocation.parse({ ...(old ? allocation.strip().parse(old) : {}), ...input });
			if (data.ssid && data.deviceType !== 'AP') invalid('SSID hanya untuk access point.');
			if ((data.nvrRef || data.channel) && data.deviceType !== 'CCTV')
				invalid('Referensi NVR dan channel hanya untuk CCTV.');
			if (data.portNote && !['ROUTER', 'SWITCH', 'AP'].includes(data.deviceType))
				invalid('Catatan port hanya untuk router, switch atau AP.');
			const parent =
				(await tx.networkSubnet.findUnique({ where: { id: data.subnetId } })) ?? missing();
			if (!parent.isActive) conflict('Subnet nonaktif.');
			checkHost(parent.cidr, data.ipAddress);
			if (parent.gateway === data.ipAddress) invalid('IP dicadangkan untuk gateway.');
			if (data.locationId) {
				const rows =
					(await tx.$queryRaw`SELECT id FROM "Location" WHERE id=${data.locationId} AND "isActive" FOR SHARE`) as {
						id: string;
					}[];
				if (!rows.length) invalid('Lokasi tidak aktif atau tidak ditemukan.');
			}
			if (data.assetId) await lockActiveAsset(tx, data.assetId);
			const move = old && (old.ipAddress !== data.ipAddress || old.subnetId !== data.subnetId);
			if (old && move) await releaseRow(tx, old, actor.id, ip);
			const row =
				old && !move
					? await tx.networkAllocation.update({ where: { id: old.id, releasedAt: null }, data })
					: await tx.networkAllocation.create({ data });
			await writeAuditLog(tx, {
				actorId: actor.id,
				action: old && !move ? 'IP_UPDATED' : 'IP_ALLOCATED',
				entityType: 'NetworkAllocation',
				entityId: row.id,
				before: old ? allocation.strip().parse(old) : null,
				after: { ...data, previousId: move ? old?.id : null },
				ip
			});
			return { allocation: allocationDto(row) };
		});
	} catch (e) {
		if (
			e instanceof Error &&
			/P2002|Unique constraint|active_ip_unique|Invalid subnet host/.test(e.message)
		)
			conflict('IP tidak tersedia. Cari saran IP kosong lagi.');
		throw e;
	}
}
