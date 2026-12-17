import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { ConsumableStockTx, ConsumableItem, Prisma } from '@prisma/client';
import { prisma } from '$lib/server/db';
import { assertCan, type PolicyUser } from '$lib/server/policy';
import { runInTx, writeAuditLog, type DbTx } from '$lib/server/audit';
import { lockUsers, lockSyncOp, lockTicket, lockMasters, lockConsumables } from '$lib/server/locks';
import { paginationQuerySchema } from '$lib/shared/schemas/master';
import { lockAdmin, upgradeSchema, applyProfile } from './cmdbService';
import { enqueueLowStock } from './warrantyService';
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

const integer = z.number().int().min(0).max(2147483647);
const master = z
	.object({
		sku: label.max(60).toUpperCase(),
		name: label,
		unit: label.max(40),
		minStock: integer.optional(),
		isActive: z.boolean().optional()
	})
	.strict();
const patch = master.partial().extend({ version: integer });
const targets = z.object({
	supportTicketId: ref,
	maintenanceTicketId: ref,
	assetId: ref,
	departmentId: ref,
	recipientUserId: ref
});
const querySchema = paginationQuerySchema
	.merge(targets)
	.extend({ search: label.optional(), isActive: flag, lowStock: flag });
const op = targets.extend({ clientOpId: label, note: label.max(500).nullish() }).strict();
const movement = op.extend({
	direction: z.enum(['IN', 'OUT']),
	quantity: integer.min(1),
	upgrade: upgradeSchema.optional()
});
const correction = op.extend({ note: label.max(500) });
const itemSelect = {
	id: true,
	sku: true,
	name: true,
	unit: true,
	minStock: true,
	stock: true,
	isActive: true,
	version: true,
	createdAt: true,
	updatedAt: true
} as const;
function itemDto({
	id,
	sku,
	name,
	unit,
	minStock,
	stock,
	isActive,
	version,
	createdAt,
	updatedAt
}: Prisma.ConsumableItemGetPayload<{ select: typeof itemSelect }>) {
	return {
		id,
		sku,
		name,
		unit,
		minStock,
		stock,
		isActive,
		version,
		createdAt,
		updatedAt,
		lowStock: isActive && stock <= minStock
	};
}
function entryDto(t: ConsumableStockTx) {
	return {
		id: t.id,
		itemId: t.itemId,
		direction: t.direction,
		quantity: t.quantity,
		balanceAfter: t.balanceAfter,
		actorId: t.actorId,
		clientOpId: t.clientOpId,
		note: t.note,
		...targets.parse(t),
		reversalOfId: t.reversalOfId,
		createdAt: t.createdAt
	};
}
export async function listConsumables(actor: Actor, query: unknown = {}) {
	assertCan(actor, 'consumable:read');
	const q = querySchema.parse(query);
	const filter = targets.parse(q);
	const contains = { contains: q.search, mode: 'insensitive' as const };
	const where: Prisma.ConsumableItemWhereInput = {
		isActive: q.lowStock ? true : q.isActive,
		...(q.search ? { OR: [{ sku: contains }, { name: contains }] } : {}),
		...(q.lowStock ? { stock: { lte: prisma.consumableItem.fields.minStock } } : {}),
		...(Object.keys(filter).length ? { stockTransactions: { some: filter } } : {})
	};
	const [rows, total] = await Promise.all([
		prisma.consumableItem.findMany({
			where,
			select: itemSelect,
			orderBy: { sku: 'asc' },
			skip: (q.page - 1) * q.pageSize,
			take: q.pageSize
		}),
		prisma.consumableItem.count({ where })
	]);
	return paged(rows.map(itemDto), total, q);
}
export async function getConsumable(actor: Actor, id: string) {
	assertCan(actor, 'consumable:read');
	return {
		item: itemDto(
			(await prisma.consumableItem.findUnique({ where: { id }, select: itemSelect })) ?? missing()
		)
	};
}
export async function listTransactions(actor: Actor, itemId: string, query: unknown = {}) {
	assertCan(actor, 'consumable:read');
	const q = querySchema.parse(query);
	const where = { itemId, ...targets.parse(q) };
	const [rows, total] = await Promise.all([
		prisma.consumableStockTx.findMany({
			where,
			orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
			skip: (q.page - 1) * q.pageSize,
			take: q.pageSize,
			include: { actor: { select: { name: true } }, reversal: { select: { id: true } } }
		}),
		prisma.consumableStockTx.count({ where })
	]);
	return paged(
		rows.map((t) => ({
			...entryDto(t),
			actorName: t.actor.name,
			reversedById: t.reversal?.id ?? null
		})),
		total,
		q
	);
}

function low(item: ConsumableItem) {
	return item.isActive && item.stock <= item.minStock;
}
async function alertTransition(
	tx: DbTx,
	old: ConsumableItem | null,
	row: ConsumableItem,
	actorId: string
) {
	if (Boolean(old && low(old)) === low(row)) return;
	await tx.consumableItem.update({
		where: { id: row.id },
		data: { lowStockVersion: low(row) ? row.version : null }
	});
	if (low(row)) await enqueueLowStock(tx, row, actorId);
}
export async function saveConsumable(actor: Actor, id: string | null, body: unknown, ip?: string) {
	assertCan(actor, 'consumable:manage');
	return runInTx(undefined, async (tx) => {
		await lockAdmin(tx, actor.id);
		let old: ConsumableItem | null = null,
			row: ConsumableItem;
		if (id) {
			const { version, ...data } = patch.parse(body);
			await lockConsumables(tx, [id]);
			old = (await tx.consumableItem.findUnique({ where: { id } })) ?? missing();
			if (version !== old.version) conflict('Versi barang berubah. Muat ulang data.');
			if (data.isActive === false && old.stock)
				conflict('Kosongkan stok sebelum menonaktifkan barang.');
			if (
				data.unit &&
				data.unit !== old.unit &&
				(await tx.consumableStockTx.count({ where: { itemId: id } }))
			)
				conflict('Satuan sudah digunakan dalam jurnal.');
			row = await tx.consumableItem.update({
				where: { id, version },
				data: { ...data, version: { increment: 1 } }
			});
		} else row = await tx.consumableItem.create({ data: master.parse(body) });
		await alertTransition(tx, old, row, actor.id);
		await writeAuditLog(tx, {
			actorId: actor.id,
			action: id ? 'CONSUMABLE_UPDATED' : 'CONSUMABLE_CREATED',
			entityType: 'ConsumableItem',
			entityId: row.id,
			before: old ? itemMaster(old) : null,
			after: itemMaster(row),
			ip
		});
		return { item: itemDto(row) };
	});
}
function itemMaster({ name, sku, unit, minStock, isActive }: ConsumableItem) {
	return { name, sku, unit, minStock, isActive };
}

type Targets = z.infer<typeof targets>;
function hasTarget(t: Targets) {
	return Object.values(t).some(Boolean);
}
async function checkTargets(tx: DbTx, t: Targets, actor: PolicyUser) {
	const support = t.supportTicketId
		? ((await tx.supportTicket.findUnique({
				where: { id: t.supportTicketId },
				select: { status: true, assetId: true, maintenanceTicketId: true, requesterId: true }
			})) ?? missing())
		: null;
	const maintenance = t.maintenanceTicketId
		? ((await tx.maintenanceTicket.findUnique({
				where: { id: t.maintenanceTicketId },
				select: { status: true, assetId: true }
			})) ?? missing())
		: null;
	if (support) assertCan(actor, 'helpdesk:read', support);
	if (maintenance) assertCan(actor, 'maintenance:read');
	if (
		(support && ['CLOSED', 'CANCELLED'].includes(support.status)) ||
		maintenance?.status === 'DONE'
	)
		conflict('Tiket tujuan sudah selesai.');
	if (support && maintenance && support.maintenanceTicketId !== t.maintenanceTicketId)
		invalid('Kedua tiket tidak terhubung.');
	if (new Set([t.assetId, support?.assetId, maintenance?.assetId].filter(Boolean)).size > 1)
		invalid('Aset tidak sesuai tiket.');
	if (
		t.departmentId &&
		!(await tx.department.count({ where: { id: t.departmentId, isActive: true } }))
	)
		invalid('Departemen tidak aktif atau tidak ditemukan.');
	if (
		t.recipientUserId &&
		!(await tx.user.count({ where: { id: t.recipientUserId, isActive: true } }))
	)
		invalid('Penerima tidak aktif atau tidak ditemukan.');
	return t.assetId ?? maintenance?.assetId ?? support?.assetId;
}

export async function postStock(
	actor: Actor,
	id: string,
	body: unknown,
	reverse = false,
	ip?: string
) {
	assertCan(actor, reverse ? 'consumable:correct' : 'consumable:read');
	const input = reverse ? correction.parse(body) : movement.parse(body);
	const move = 'direction' in input ? input : null;
	const action = !move
		? 'consumable:correct'
		: move.direction === 'OUT'
			? 'consumable:out'
			: 'consumable:in';
	assertCan(actor, action);
	if (move?.upgrade) {
		assertCan(actor, 'consumable:manage');
		if (move.direction !== 'OUT' || !move.assetId)
			invalid('Upgrade memerlukan pengeluaran untuk aset.');
	}
	// Zod menghasilkan urutan field tetap, termasuk objek upgrade.
	const { clientOpId } = input;
	const requestHash = createHash('sha256')
		.update(JSON.stringify({ id, reverse, input }))
		.digest('hex');
	return runInTx(undefined, async (tx) => {
		await lockSyncOp(tx, clientOpId);
		const replay = await tx.consumableStockTx.findUnique({ where: { clientOpId } });
		const original =
			reverse && !replay
				? ((await tx.consumableStockTx.findUnique({ where: { id } })) ?? missing())
				: null;
		const historic = original ? targets.parse(original) : {};
		const provided = targets.parse(input);
		const copy = hasTarget(historic);
		const target = copy ? historic : provided;
		await lockUsers(tx, [actor.id, target.recipientUserId ?? '']);
		const current = await tx.user.findUnique({
			where: { id: actor.id },
			select: { id: true, role: true, isActive: true }
		});
		assertCan(current, action);
		if (move?.upgrade) assertCan(current, 'consumable:manage');
		if (replay) {
			if (replay.actorId !== actor.id || replay.requestHash !== requestHash)
				conflict('ID operasi sudah dipakai untuk transaksi berbeda.');
			return { transaction: entryDto(replay), idempotentReplay: true };
		}
		if (original?.reversalOfId) conflict('Koreksi tidak dapat dibalik lagi.');
		if (copy && hasTarget(provided)) invalid('Tujuan otomatis mengikuti transaksi asal.');
		const direction = move?.direction ?? (original?.direction === 'OUT' ? 'IN' : 'OUT');
		const quantity = move?.quantity ?? original!.quantity;
		const itemId = original?.itemId ?? id;
		if (direction === 'OUT' && !hasTarget(target))
			invalid('Pilih minimal satu tujuan pengeluaran.');
		const ticketIds = [target.supportTicketId, target.maintenanceTicketId].filter(
			(v): v is string => !!v
		);
		for (const key of [...new Set(ticketIds)].sort()) await lockTicket(tx, key);
		if (target.departmentId) await lockMasters(tx, ['department:' + target.departmentId]);
		await lockConsumables(tx, [itemId]);
		if (original && (await tx.consumableStockTx.count({ where: { reversalOfId: id } })))
			conflict('Transaksi sudah dikoreksi.');
		const old = (await tx.consumableItem.findUnique({ where: { id: itemId } })) ?? missing();
		const assetId = copy ? null : await checkTargets(tx, target, current);
		if (assetId) await lockActiveAsset(tx, assetId);
		const out = direction === 'OUT';
		const changed = await tx.consumableItem.updateMany({
			where: {
				id: itemId,
				isActive: true,
				version: old.version,
				stock: out ? { gte: quantity } : { lte: 2147483647 - quantity }
			},
			data: { stock: { increment: out ? -quantity : quantity }, version: { increment: 1 } }
		});
		if (!changed.count) conflict('Stok tidak cukup, barang nonaktif, atau saldo melampaui batas.');
		const row = await tx.consumableItem.findUniqueOrThrow({ where: { id: itemId } });
		const entry = await tx.consumableStockTx.create({
			data: {
				itemId,
				direction,
				quantity,
				balanceAfter: row.stock,
				actorId: actor.id,
				clientOpId,
				requestHash,
				note: input.note,
				...target,
				reversalOfId: original?.id,
				createdAt: new Date()
			}
		});
		if (move?.upgrade) await applyProfile(tx, current, move.assetId!, move.upgrade, ip, entry.id);
		await writeAuditLog(tx, {
			actorId: actor.id,
			action: original ? 'STOCK_REVERSED' : 'STOCK_' + direction,
			entityType: 'ConsumableStockTx',
			entityId: entry.id,
			after: {
				itemId,
				direction,
				quantity,
				balanceAfter: row.stock,
				reversalOfId: entry.reversalOfId
			},
			ip
		});
		await alertTransition(tx, old, row, actor.id);
		return { transaction: entryDto(entry), idempotentReplay: false };
	});
}
