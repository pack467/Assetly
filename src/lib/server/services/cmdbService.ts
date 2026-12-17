import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '$lib/server/db';
import { assertCan, can, type PolicyUser } from '$lib/server/policy';
import { runInTx, writeAuditLog, type DbTx } from '$lib/server/audit';
import { lockUsers, lockMasters, trackAssetRowLockInTest } from '$lib/server/locks';
import { technicalFields, purchaseFields, mapProfileDto, pickFields } from '$lib/server/dto';
import { paginationQuerySchema } from '$lib/shared/schemas/master';
import { AppError } from '$lib/shared/errors';

type Actor = PolicyUser | null | undefined;
type Master = 'department' | 'vendor';
const text = z.string().trim().min(1).max(160);
const optional = text.nullish();
const department = z
	.object({ code: text.max(40).toUpperCase(), name: text, isActive: z.boolean().optional() })
	.strict();
const vendor = department.extend({
	address: text.max(500).nullish(),
	serviceContact: optional,
	phone: optional,
	email: text.email().nullish()
});
const date = z
	.union([z.string().date(), z.string().datetime({ offset: true })])
	.transform((v) => new Date(v))
	.nullish();
const capacity = z.number().int().positive().max(2147483647).nullish();
const profileSchema = z
	.object({
		version: z.number().int().nonnegative(),
		departmentId: z.string().uuid().nullish(),
		supplierId: z.string().uuid().nullish(),
		cpu: optional,
		ramGb: capacity,
		ramType: optional,
		storageGb: capacity,
		storageType: optional,
		os: optional,
		osEdition: optional,
		hostname: optional,
		macAddress: text
			.toUpperCase()
			.regex(
				/^(?:[A-F0-9]{12}|(?:[A-F0-9]{2}:){5}[A-F0-9]{2}|(?:[A-F0-9]{2}-){5}[A-F0-9]{2})$/,
				'Format MAC tidak valid.'
			)
			.transform((s) => s.match(/[A-F0-9]{2}/g)!.join(':'))
			.nullish(),
		remoteProvider: z.enum(['RustDesk', 'AnyDesk']).nullish(),
		remoteId: optional,
		poNumber: optional,
		purchasePrice: z
			.union([z.string(), z.number()])
			.transform(String)
			.pipe(z.string().regex(/^\d{1,12}(?:\.\d{1,2})?$/))
			.nullish(),
		purchasedAt: date,
		warrantyStartsAt: date,
		warrantyExpiresAt: date
	})
	.strict();

const querySchema = paginationQuerySchema.extend({
	search: z.string().trim().max(160).optional(),
	isActive: z.enum(['true', 'false']).optional()
});
function paged(
	items: unknown[],
	total: number,
	{ page, pageSize }: z.infer<typeof paginationQuerySchema>
) {
	return {
		items,
		pagination: { total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) }
	};
}
function missing(): never {
	throw new AppError('NOT_FOUND', 'Data tidak ditemukan.');
}
export async function lockAdmin(tx: DbTx, id: string) {
	await lockUsers(tx, [id]);
	assertCan(
		await tx.user.findUnique({ where: { id }, select: { id: true, role: true, isActive: true } }),
		'master:manage'
	);
}
export async function requireActiveMasters(
	tx: DbTx,
	departmentId?: string | null,
	supplierId?: string | null
) {
	const keys = [];
	if (departmentId) keys.push('department:' + departmentId);
	if (supplierId) keys.push('vendor:' + supplierId);
	await lockMasters(tx, keys);
	if (departmentId && !(await tx.department.count({ where: { id: departmentId, isActive: true } })))
		throw new AppError('VALIDATION_ERROR', 'Departemen tidak aktif atau tidak ditemukan.');
	if (supplierId && !(await tx.vendor.count({ where: { id: supplierId, isActive: true } })))
		throw new AppError('VALIDATION_ERROR', 'Vendor tidak aktif atau tidak ditemukan.');
}

export async function listMaster(actor: Actor, kind: Master, query: unknown = {}, lookup = false) {
	assertCan(actor, lookup && kind === 'department' ? 'department:lookup' : 'master:manage');
	const { page, pageSize, search, isActive } = querySchema.parse(query);
	const contains = { contains: search, mode: 'insensitive' as const };
	const where = {
		isActive: lookup ? true : isActive === undefined ? undefined : isActive === 'true',
		...(search ? { OR: [{ name: contains }, { code: contains }] } : {})
	};
	const args = {
		where,
		orderBy: { code: 'asc' as const },
		skip: (page - 1) * pageSize,
		take: pageSize
	};
	const [items, total] =
		kind === 'department'
			? await Promise.all([
					lookup
						? prisma.department.findMany({ ...args, select: { id: true, code: true, name: true } })
						: prisma.department.findMany(args),
					prisma.department.count({ where })
				])
			: await Promise.all([prisma.vendor.findMany(args), prisma.vendor.count({ where })]);
	return paged(items, total, { page, pageSize });
}
async function getRow(tx: DbTx, kind: Master, id: string) {
	const where = { id };
	return (
		(kind === 'department'
			? await tx.department.findUnique({ where })
			: await tx.vendor.findUnique({ where })) ?? missing()
	);
}
export async function readMaster(actor: Actor, kind: Master, id: string) {
	assertCan(actor, 'master:manage');
	return { [kind]: await getRow(prisma, kind, id) };
}
export async function saveMaster(
	actor: Actor,
	kind: Master,
	body: unknown,
	ip?: string,
	id?: string
) {
	assertCan(actor, 'master:manage');
	const schema = kind === 'vendor' ? vendor : department;
	const data = (id ? schema.partial() : schema).parse(body);
	if (!Object.keys(data).length) throw new AppError('VALIDATION_ERROR', 'Perubahan kosong.');
	try {
		return await runInTx(undefined, async (tx) => {
			await lockAdmin(tx, actor.id);
			if (id) await lockMasters(tx, [kind + ':' + id]);
			const before = id ? await getRow(tx, kind, id) : null;
			const row =
				kind === 'department'
					? id
						? await tx.department.update({ where: { id }, data })
						: await tx.department.create({ data: department.parse(data) })
					: id
						? await tx.vendor.update({ where: { id }, data })
						: await tx.vendor.create({ data: vendor.parse(data) });
			await writeAuditLog(tx, {
				actorId: actor.id,
				action: kind.toUpperCase() + (id ? '_UPDATED' : '_CREATED'),
				entityType: kind === 'department' ? 'Department' : 'Vendor',
				entityId: row.id,
				before: before ? JSON.parse(JSON.stringify(before)) : null,
				after: JSON.parse(JSON.stringify(row)),
				ip
			});
			return { [kind]: row };
		});
	} catch (e) {
		if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')
			throw new AppError('DUPLICATE_OPERATION', 'Kode sudah digunakan.');
		throw e;
	}
}

const specKeys = [...technicalFields, 'departmentId'] as const;
const profileSelect = {
	id: true,
	version: true,
	departmentId: true,
	cpu: true,
	ramGb: true,
	ramType: true,
	storageGb: true,
	storageType: true,
	os: true,
	osEdition: true,
	hostname: true,
	macAddress: true,
	warrantyStartsAt: true,
	warrantyExpiresAt: true
} as const;
const adminSelect = {
	...profileSelect,
	supplierId: true,
	poNumber: true,
	purchasePrice: true,
	purchasedAt: true,
	remoteProvider: true,
	remoteId: true
} as const;
export async function getProfile(actor: Actor, id: string, technicalOnly = false) {
	assertCan(actor, 'cmdb:read');
	const row = await prisma.asset.findUnique({
		where: { id },
		select: !technicalOnly && can(actor, 'master:manage') ? adminSelect : profileSelect
	});
	return { profile: mapProfileDto(actor, row ?? missing()) };
}
function jsonField(value: unknown): string | number | null {
	if (value === null || typeof value === 'number') return value;
	return value instanceof Date ? value.toISOString() : String(value);
}
export async function patchProfile(actor: Actor, id: string, body: unknown, ip?: string) {
	assertCan(actor, 'master:manage');
	const { version, ...data } = profileSchema.parse(body);
	return runInTx(undefined, async (tx) => {
		await lockAdmin(tx, actor.id);
		await requireActiveMasters(tx, data.departmentId, data.supplierId);
		return applyProfile(tx, actor, id, { version, ...data }, ip);
	});
}
export const upgradeSchema = profileSchema.pick({
	version: true,
	cpu: true,
	ramGb: true,
	ramType: true,
	storageGb: true,
	storageType: true,
	os: true,
	osEdition: true,
	hostname: true,
	macAddress: true
});
export async function applyProfile(
	tx: DbTx,
	actor: PolicyUser,
	id: string,
	{ version, ...data }: z.infer<typeof profileSchema>,
	ip?: string,
	stockTransactionId?: string
) {
	assertCan(actor, 'master:manage');
	trackAssetRowLockInTest(tx, id);
	await tx.$queryRaw`SELECT id FROM "Asset" WHERE id=${id} FOR UPDATE`;
	const old = (await tx.asset.findUnique({ where: { id }, select: adminSelect })) ?? missing();
	if (old.version !== version)
		throw new AppError('DUPLICATE_OPERATION', 'Versi aset berubah. Muat ulang profil.');
	const next = { ...old, ...data };
	if (
		next.warrantyStartsAt &&
		next.warrantyExpiresAt &&
		next.warrantyExpiresAt < next.warrantyStartsAt
	)
		throw new AppError('VALIDATION_ERROR', 'Akhir garansi mendahului tanggal mulai.');
	const updated = await tx.asset.updateMany({
		where: { id, version },
		data: { ...data, version: { increment: 1 } }
	});
	if (!updated.count) throw new AppError('DUPLICATE_OPERATION', 'Versi aset berubah.');
	const row = await tx.asset.findUniqueOrThrow({ where: { id }, select: adminSelect });
	let changed = false;
	for (const [action, keys] of [
		['ASSET_SPEC_CHANGED', specKeys],
		['ASSET_PURCHASE_CHANGED', purchaseFields]
	] as const) {
		const before: Record<string, string | number | null> = {},
			after: typeof before = {};
		for (const key of keys) {
			const k = key;
			if (jsonField(old[k]) !== jsonField(row[k])) {
				before[key] = jsonField(old[k]);
				after[key] = jsonField(row[k]);
			}
		}
		if (!Object.keys(after).length) continue;
		changed = true;
		await writeAuditLog(tx, {
			action,
			actorId: actor.id,
			entityType: 'Asset',
			entityId: id,
			before: { ...before, version },
			after: {
				...after,
				version: row.version,
				...(stockTransactionId ? { stockTransactionId } : {})
			},
			ip
		});
	}
	if (!changed) throw new AppError('VALIDATION_ERROR', 'Tidak ada perubahan profil.');
	return { profile: mapProfileDto(actor, row) };
}
export async function specHistory(actor: Actor, id: string, query: unknown = {}) {
	assertCan(actor, 'cmdb:read');
	const { page, pageSize } = paginationQuerySchema.parse(query);
	if (!(await prisma.asset.count({ where: { id } }))) missing();
	const where = { entityType: 'Asset', entityId: id, action: 'ASSET_SPEC_CHANGED' };
	const [rows, total] = await Promise.all([
		prisma.auditLog.findMany({
			where,
			orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
			select: { createdAt: true, before: true, after: true },
			take: pageSize,
			skip: (page - 1) * pageSize
		}),
		prisma.auditLog.count({ where })
	]);
	const safe = (v: Prisma.JsonValue) =>
		pickFields((v ?? {}) as Record<string, unknown>, [...specKeys, 'version']);
	return paged(
		rows.map((r) => ({ createdAt: r.createdAt, before: safe(r.before), after: safe(r.after) })),
		total,
		{ page, pageSize }
	);
}
export function wibDay(d: Date) {
	return new Date(d.getTime() + 7 * 3600000).toISOString().slice(0, 10);
}
export function warrantyWindow(now: Date, days = 30) {
	const gte = new Date(wibDay(now) + 'T00:00:00+07:00');
	return { gte, lt: new Date(gte.getTime() + (days + 1) * 86400000) };
}
export async function listWarranties(actor: Actor, query: unknown = {}, now = new Date()) {
	assertCan(actor, 'cmdb:read');
	const { page, pageSize, days } = paginationQuerySchema
		.extend({ days: z.coerce.number().int().min(0).max(365).default(30) })
		.parse(query);
	const where = {
		status: { not: 'RETIRED' as const },
		warrantyExpiresAt: warrantyWindow(now, days)
	};
	const [items, total] = await Promise.all([
		prisma.asset.findMany({
			where,
			orderBy: [{ warrantyExpiresAt: 'asc' }, { id: 'asc' }],
			skip: (page - 1) * pageSize,
			take: pageSize,
			select: { id: true, code: true, name: true, warrantyExpiresAt: true }
		}),
		prisma.asset.count({ where })
	]);
	return paged(items, total, { page, pageSize });
}
