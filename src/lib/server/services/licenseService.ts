import { assertNoOpenClearance } from './clearanceGuard';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '$lib/server/db';
import { assertCan, type PolicyUser, type PolicyAction } from '$lib/server/policy';
import { runInTx, writeAuditLog, type DbTx } from '$lib/server/audit';
import { lockMasters, lockUsers, lockContracts, trackAssetRowLockInTest } from '$lib/server/locks';
import { AppError } from '$lib/shared/errors';
import {
	createContractSchema,
	patchContractSchema,
	renewContractSchema,
	assignSeatSchema,
	releaseSeatSchema,
	contractFilters,
	pages,
	tierNames
} from '$lib/shared/schemas/license';
import { computeOperation2CHash, lockAndCheckOperation2C, recordOperation2C } from './operation2c';
import { licenseCalendar } from './licenseCalendar';

type Actor = PolicyUser | null | undefined;
function validate<T extends z.ZodTypeAny>(schema: T, input: unknown): z.output<T> {
	const parsed = schema.safeParse(input);
	if (!parsed.success)
		throw new AppError(
			'VALIDATION_ERROR',
			'Periksa kolom, tanggal dan kuota. Hanya referensi administratif tanpa rahasia yang diperbolehkan.'
		);
	return parsed.data;
}
function conflict(message: string): never {
	throw new AppError('VALIDATION_ERROR', message, undefined, 409);
}
function missing(): never {
	throw new AppError('NOT_FOUND', 'Kontrak atau alokasi tidak ditemukan.');
}
const date = (s?: string | null) => (s ? new Date(s) : null);
const selection = {
	id: true,
	code: true,
	name: true,
	kind: true,
	isActive: true,
	version: true,
	renewalVersion: true,
	startsOn: true,
	expiresOn: true,
	referenceNo: true,
	seatLimit: true,
	vendorId: true,
	vendor: { select: { id: true, name: true, isActive: true } },
	_count: { select: { licenseSeats: { where: { releasedAt: null } } } }
} satisfies Prisma.LicenseContractSelect;
function project({
	_count,
	...row
}: Prisma.LicenseContractGetPayload<{ select: typeof selection }>) {
	const used = _count.licenseSeats;
	return {
		...row,
		startsOn: row.startsOn?.toISOString().slice(0, 10) ?? null,
		expiresOn: row.expiresOn?.toISOString().slice(0, 10) ?? null,
		used,
		remaining: row.seatLimit === null ? null : row.seatLimit - used
	};
}
export async function listContracts(actor: Actor, input: unknown = {}) {
	assertCan(actor, 'license:read');
	const { page, pageSize, kind, vendorId, isActive, window } = validate(contractFilters, input);
	const { ranges } = licenseCalendar(new Date());
	const where: Prisma.LicenseContractWhereInput = {
		kind,
		vendorId,
		isActive: isActive === undefined ? undefined : isActive === 'true',
		expiresOn: window ? ranges[window] : undefined
	};
	const groups = [...tierNames, 'EXPIRED'] as const;
	const [rows, total, counts] = await Promise.all([
		prisma.licenseContract.findMany({
			where,
			select: selection,
			orderBy: [{ expiresOn: 'asc' }, { id: 'asc' }],
			take: pageSize,
			skip: (page - 1) * pageSize
		}),
		prisma.licenseContract.count({ where }),
		Promise.all(
			groups.map((k) =>
				prisma.licenseContract.count({ where: { isActive: true, expiresOn: ranges[k] } })
			)
		)
	]);
	return {
		items: rows.map(project),
		pagination: { total, page, pageSize, totalPages: Math.ceil(total / pageSize) },
		summary: Object.fromEntries(groups.map((k, i) => [k, counts[i]]))
	};
}
export async function getContract(actor: Actor, id: string) {
	assertCan(actor, 'license:read');
	const row = await prisma.licenseContract.findUnique({ where: { id }, select: selection });
	return { contract: project(row ?? missing()) };
}
export async function listSeats(actor: Actor, contractId: string, input: unknown = {}) {
	assertCan(actor, 'license:read');
	const { page, pageSize } = validate(pages, input);
	if (!(await prisma.licenseContract.count({ where: { id: contractId } }))) missing();
	const who = { select: { id: true, name: true } };
	const [items, total] = await Promise.all([
		prisma.licenseSeatAssignment.findMany({
			where: { contractId },
			take: pageSize,
			skip: (page - 1) * pageSize,
			orderBy: [{ assignedAt: 'desc' }, { id: 'asc' }],
			select: {
				id: true,
				userId: true,
				assetId: true,
				user: who,
				asset: { select: { id: true, name: true, code: true, status: true } },
				assignedAt: true,
				assignedBy: who,
				releasedAt: true,
				releasedBy: who,
				releaseReason: true
			}
		}),
		prisma.licenseSeatAssignment.count({ where: { contractId } })
	]);
	return { items, pagination: { total, page, pageSize, totalPages: Math.ceil(total / pageSize) } };
}

async function vendor(tx: DbTx, id?: string | null) {
	if (!id) return;
	await lockMasters(tx, ['vendor:' + id]);
	if (!(await tx.vendor.count({ where: { id, isActive: true } })))
		throw new AppError('VALIDATION_ERROR', 'Vendor harus aktif.');
}
async function locked(tx: DbTx, id: string, version?: number) {
	await lockContracts(tx, [id]);
	await tx.$queryRaw`SELECT id FROM "LicenseContract" WHERE id=${id} FOR UPDATE`;
	const row =
		(await tx.licenseContract.findUnique({ where: { id }, select: selection })) ?? missing();
	if (version !== undefined && row.version !== version)
		conflict('Versi berubah. Muat ulang kontrak.');
	return row;
}
async function device(tx: DbTx, id: string) {
	trackAssetRowLockInTest(tx, id);
	await tx.$queryRaw`SELECT id FROM "Asset" WHERE id=${id} FOR UPDATE`;
	return (await tx.asset.findUnique({ where: { id }, select: { status: true } })) ?? missing();
}
async function transaction<T>(fn: (tx: DbTx) => Promise<T>) {
	try {
		return await runInTx(undefined, fn);
	} catch (e) {
		if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')
			conflict('Kode atau alokasi aktif sudah ada.');
		throw e;
	}
}
function command(
	actor: PolicyUser,
	action: string,
	required: PolicyAction,
	routeKey: string,
	payload: { clientOpId: string },
	target: string | null | undefined,
	write: (tx: DbTx) => Promise<string>,
	ip?: string
) {
	const params = {
		action,
		actorId: actor.id,
		clientOpId: payload.clientOpId,
		requestHash: computeOperation2CHash({ action, routeKey, payload })
	};
	const resultType = action.startsWith('LICENSE_SEAT_')
		? 'LicenseSeatAssignment'
		: 'LicenseContract';
	return transaction(async (tx) => {
		const { replay } = await lockAndCheckOperation2C(tx, {
			...params,
			opAction: action,
			allL2UserIds: target ? [target] : [],
			requiredPolicyActions: [{ action: required }]
		});
		if (replay) return { id: replay.resultId, idempotentReplay: true };
		const id = await write(tx);
		await writeAuditLog(tx, {
			actorId: actor.id,
			action,
			entityType: resultType,
			entityId: id,
			ip
		});
		await recordOperation2C(tx, { ...params, resultType, resultId: id });
		return { id, idempotentReplay: false };
	});
}
export async function createContract(actor: Actor, input: unknown, ip?: string) {
	assertCan(actor, 'license:manage');
	const v = validate(createContractSchema, input);
	return command(
		actor,
		'LICENSE_CREATED',
		'license:manage',
		'create',
		v,
		null,
		async (tx) => {
			await vendor(tx, v.vendorId);
			const row = await tx.licenseContract.create({
				data: {
					code: v.code,
					kind: v.kind,
					name: v.name,
					referenceNo: v.referenceNo,
					vendorId: v.vendorId,
					startsOn: date(v.startsOn),
					expiresOn: date(v.expiresOn),
					seatLimit: v.seatLimit,
					isActive: v.isActive
				}
			});
			return row.id;
		},
		ip
	);
}
export async function deviceSeats(actor: Actor, assetIds: string[]) {
	assertCan(actor, 'license:read');
	return prisma.licenseSeatAssignment.findMany({
		where: { assetId: { in: assetIds }, releasedAt: null },
		select: { assetId: true, contract: { select: { id: true, code: true, name: true } } }
	});
}
export async function patchContract(actor: Actor, id: string, input: unknown, ip?: string) {
	assertCan(actor, 'license:manage');
	const v = validate(patchContractSchema, input);
	return transaction(async (tx) => {
		await lockUsers(tx, [actor.id]);
		assertCan(
			await tx.user.findUnique({
				where: { id: actor.id },
				select: { id: true, isActive: true, role: true }
			}),
			'license:manage'
		);
		if (v.vendorId) await lockMasters(tx, ['vendor:' + v.vendorId]);
		const old = await locked(tx, id, v.version);
		if (
			v.vendorId &&
			v.vendorId !== old.vendorId &&
			!(await tx.vendor.count({ where: { id: v.vendorId, isActive: true } }))
		)
			throw new AppError('VALIDATION_ERROR', 'Vendor harus aktif.');
		const limit = v.seatLimit === undefined ? old.seatLimit : v.seatLimit;
		const start = v.startsOn === undefined ? old.startsOn : date(v.startsOn);
		if (
			(old.kind === 'SOFTWARE') !== (limit !== null) ||
			(start && old.expiresOn && start > old.expiresOn)
		)
			throw new AppError('VALIDATION_ERROR', 'Tanggal atau kuota tidak sesuai.');
		if (old._count.licenseSeats && (v.isActive === false || (limit ?? 0) < old._count.licenseSeats))
			conflict('Lepas seat aktif terlebih dahulu.');
		const result = await tx.licenseContract.update({
			where: { id, version: v.version },
			data: { ...v, startsOn: start, version: { increment: 1 } },
			select: selection
		});
		await writeAuditLog(tx, {
			action: 'LICENSE_UPDATED',
			actorId: actor.id,
			entityType: 'LicenseContract',
			entityId: id,
			after: { version: result.version, fields: Object.keys(v) },
			ip
		});
		return { contract: project(result) };
	});
}
export async function renewContract(actor: Actor, id: string, input: unknown, ip?: string) {
	assertCan(actor, 'license:manage');
	const v = validate(renewContractSchema, input);
	return command(
		actor,
		'LICENSE_RENEWED',
		'license:manage',
		id,
		v,
		null,
		async (tx) => {
			const old = await locked(tx, id, v.version);
			const end = new Date(v.expiresOn);
			if ((old.expiresOn && end <= old.expiresOn) || (old.startsOn && end < old.startsOn))
				throw new AppError(
					'VALIDATION_ERROR',
					'Tanggal perpanjangan harus lebih akhir dan tidak mendahului awal kontrak.'
				);
			await tx.licenseContract.update({
				where: { id, version: v.version },
				data: { expiresOn: end, version: { increment: 1 }, renewalVersion: { increment: 1 } }
			});
			return id;
		},
		ip
	);
}
export async function assignSeat(actor: Actor, contractId: string, input: unknown, ip?: string) {
	assertCan(actor, 'license:assign');
	const v = validate(assignSeatSchema, input);
	return command(
		actor,
		'LICENSE_SEAT_ASSIGNED',
		'license:assign',
		contractId,
		v,
		v.userId,
		async (tx) => {
			if (v.userId) await assertNoOpenClearance(tx, v.userId);
			const c = await locked(tx, contractId);
			if (v.userId && !(await tx.user.count({ where: { id: v.userId, isActive: true } })))
				conflict('Pengguna tidak aktif.');
			if (v.assetId && ['LOST', 'RETIRED'].includes((await device(tx, v.assetId)).status))
				conflict('Aset hilang atau afkir.');
			const { today } = licenseCalendar(new Date());
			if (
				!c.isActive ||
				c.kind !== 'SOFTWARE' ||
				(c.startsOn && c.startsOn > today) ||
				(c.expiresOn && c.expiresOn < today)
			)
				conflict('Kontrak tidak berlaku untuk alokasi.');
			if (c._count.licenseSeats >= (c.seatLimit ?? 0)) conflict('Kuota seat habis.');
			return (
				await tx.licenseSeatAssignment.create({
					data: {
						contractId,
						userId: v.userId,
						assetId: v.assetId,
						assignedById: actor.id,
						assignedAt: new Date()
					}
				})
			).id;
		},
		ip
	);
}
export async function releaseSeat(actor: Actor, id: string, input: unknown, ip?: string) {
	assertCan(actor, 'license:release');
	const v = validate(releaseSeatSchema, input);
	const seat = (await prisma.licenseSeatAssignment.findUnique({ where: { id } })) ?? missing();
	return command(
		actor,
		'LICENSE_SEAT_RELEASED',
		'license:release',
		id,
		v,
		seat.userId,
		async (tx) => {
			await locked(tx, seat.contractId);
			if (seat.assetId) await device(tx, seat.assetId);
			const { count } = await tx.licenseSeatAssignment.updateMany({
				where: { id, releasedAt: null },
				data: { releasedAt: new Date(), releasedById: actor.id, releaseReason: v.releaseReason }
			});
			if (!count) conflict('Seat sudah dilepas.');
			return id;
		},
		ip
	);
}
