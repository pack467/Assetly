import { beforeAll, afterAll, afterEach, it, expect, vi } from 'vitest';
import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { prisma } from '../src/lib/server/db';
import { can, type PolicyUser } from '../src/lib/server/policy';
import {
	mapAssetScanResponseDto,
	mapSupportTicketRecordDto,
	mapSyncBatchResponseDto,
	mapAssetDetailResponseDto,
	mapAssetListResponseDto
} from '../src/lib/server/dto';
import { lockConsumables, lockSubnets, lockAssetSecret } from '../src/lib/server/locks';
import {
	saveConsumable,
	postStock,
	listConsumables,
	getConsumable
} from '../src/lib/server/services/consumableService';
import { saveSubnet, saveAllocation, freeIps } from '../src/lib/server/services/ipamService';
import { runLowStockJob } from '../src/lib/server/services/warrantyService';
import { POST as allocate } from '../src/routes/api/v1/network/allocations/+server';
import { GET as stock } from '../src/routes/api/v1/consumables/+server';
import { GET as suggest } from '../src/routes/api/v1/network/subnets/[id]/free-ips/+server';
const isolated = vi.hoisted(() => {
	const schema = 'inventory_test_' + crypto.randomUUID().replaceAll('-', '');
	const url = new URL(process.env.DATABASE_URL!);
	url.searchParams.set('schema', schema);
	return { schema, url: url.toString() };
});
vi.mock('../src/lib/server/db', async () => {
	const { PrismaClient } = await import('@prisma/client');
	return { prisma: new PrismaClient({ datasourceUrl: isolated.url, log: [] }) };
});

const admin = { id: randomUUID(), role: 'ADMIN', isActive: true } as const;
const other = { ...admin, id: randomUUID() };
const staff = { ...other, id: randomUUID(), role: 'OFFICER' } as const;
const borrower = { ...other, id: randomUUID(), role: 'BORROWER' } as const;
beforeAll(async () => {
	execSync(
		process.platform === 'win32' ? 'npx.cmd prisma migrate deploy' : 'npx prisma migrate deploy',
		{ env: { ...process.env, DATABASE_URL: isolated.url }, stdio: 'pipe' }
	);
	const [row] = await prisma.$queryRaw<{ name: string }[]>`SELECT current_schema() AS name`;
	expect(row.name).toBe(isolated.schema);
	await prisma.user.createMany({
		data: [admin, other, staff, borrower].map((a) => ({
			...a,
			name: a.id,
			email: a.id + '@test.invalid',
			passwordHash: 'invalid'
		}))
	});
}, 60000);
afterAll(async () => {
	if (/^inventory_test_[0-9a-f]{32}$/.test(isolated.schema))
		await prisma.$executeRawUnsafe('DROP SCHEMA IF EXISTS "' + isolated.schema + '" CASCADE');
	await prisma.$disconnect();
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});
const event = (id: string, user: PolicyUser = admin, body?: unknown, path = '/') =>
	({
		params: { id },
		locals: { user },
		url: new URL(path, 'https://test.invalid'),
		request: new Request('https://test.invalid/', { method: 'POST', body: JSON.stringify(body) })
	}) as never;

const item = async (minStock = 0) =>
	(await saveConsumable(admin, null, { sku: randomUUID(), name: 'SSD', unit: 'unit', minStock }))
		.item.id;
const incoming = (id: string, quantity = 1) =>
	postStock(admin, id, { clientOpId: randomUUID(), direction: 'IN', quantity });
const outgoing = (quantity = 1) => ({
	clientOpId: randomUUID(),
	direction: 'OUT',
	quantity,
	recipientUserId: borrower.id
});
const reverse = (id: string) =>
	postStock(admin, id, { clientOpId: randomUUID(), note: 'Salah jumlah' }, true);
const read = async (id: string) => (await getConsumable(staff, id)).item;
async function reconcile(itemId: string) {
	const rows = await prisma.consumableStockTx.findMany({ where: { itemId } });
	expect((await read(itemId)).stock).toBe(
		rows.reduce((n, x) => n + (x.direction === 'IN' ? 1 : -1) * x.quantity, 0)
	);
}
const device = (subnetId: string, ipAddress: string) => ({
	subnetId,
	ipAddress,
	label: 'Server IT',
	deviceType: 'SERVER' as const
});
const network = async (cidr: string, gateway?: string) =>
	(await saveSubnet(admin, null, { cidr, name: 'Gedung', gateway })).subnet.id;

it('mengurutkan namespace L3 dan mendeteksi inversi', async () => {
	await prisma.$transaction(async (tx) => {
		await lockConsumables(tx, ['z', 'a', 'a']);
		await lockSubnets(tx, ['y', 'b']);
		await lockAssetSecret(tx, 'a');
	});
	await expect(
		prisma.$transaction(async (tx) => {
			await lockSubnets(tx, ['z']);
			await lockConsumables(tx, ['z']);
		})
	).rejects.toThrow(/namespace/);
	await expect(
		prisma.$transaction(async (tx) => {
			await lockSubnets(tx, ['z']);
			await lockSubnets(tx, ['a']);
		})
	).rejects.toThrow(/ASC/);
});
it('membatasi izin staf aktif dan menyaring data bersarang', async () => {
	for (const action of [
		'ipam:manage',
		'ipam:read',
		'consumable:read',
		'consumable:out',
		'consumable:in',
		'consumable:correct',
		'consumable:manage'
	] as const) {
		expect(can(admin, action)).toBe(true);
		expect(can(staff, action)).toBe(
			['consumable:read', 'consumable:out', 'ipam:read'].includes(action)
		);
		for (const actor of [null, borrower, { ...admin, isActive: false }])
			expect(can(actor, action)).toBe(false);
	}
	const secret = {
		stockTransactions: [{ note: 'private' }],
		networkAllocations: [{ label: 'private' }],
		ipAddress: 'private',
		sku: 'private'
	};
	const asset = { id: 'x', ...secret, category: secret };
	for (const a of [admin, staff, borrower, null]) {
		for (const row of [
			mapAssetScanResponseDto(a, { asset, activeLoanItem: null }),
			mapAssetDetailResponseDto(a, { asset }),
			mapAssetListResponseDto(a, { items: [asset] }),
			mapSupportTicketRecordDto(a, { asset, ...secret }),
			mapSyncBatchResponseDto(a, { results: [{ data: secret }] })
		])
			expect(JSON.stringify(row)).not.toContain('private');
	}
	expect((await stock(event('', borrower))).status).toBe(403);
	expect((await stock(event('', null as never))).status).toBe(401);
	expect((await allocate(event('', staff, {}))).status).toBe(403);
	expect((await suggest(event('', borrower))).status).toBe(403);
	await expect(
		postStock(staff, randomUUID(), { direction: 'IN', quantity: 1, clientOpId: randomUUID() })
	).rejects.toMatchObject({ status: 403 });
});
it('dua OUT terakhir hanya satu berhasil, saldo cocok dengan jurnal', async () => {
	const id = await item();
	await incoming(id);
	// Aktor dan penerima berbeda agar kontensi mencapai lock item.
	const results = await Promise.allSettled([
		postStock(admin, id, outgoing()),
		postStock(staff, id, { ...outgoing(), recipientUserId: other.id })
	]);
	expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
	expect(results.find((x) => x.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
	expect((await read(id)).stock).toBe(0);
	await reconcile(id);
});
it('replay kanonis tetap mengembalikan saldo awal, operasi berbeda ditolak', async () => {
	const id = await item();
	await incoming(id, 2);
	const payload = outgoing();
	const first = await postStock(staff, id, payload);
	await incoming(id);
	const retry = await postStock(staff, id, Object.fromEntries(Object.entries(payload).reverse()));
	expect(retry.transaction).toEqual(first.transaction);
	expect(retry.idempotentReplay).toBe(true);
	await expect(postStock(admin, id, payload)).rejects.toMatchObject({ status: 409 });
	await expect(postStock(staff, id, { ...payload, quantity: 2 })).rejects.toMatchObject({
		status: 409
	});
	await reconcile(id);
});
it('jurnal append-only, pembalikan penuh sekali dan tidak membuat saldo minus', async () => {
	const id = await item();
	const entry = (await incoming(id)).transaction;
	await expect(reverse(entry.id)).rejects.toMatchObject({ status: 400 });
	const issued = (await postStock(staff, id, outgoing())).transaction;
	const undo = () =>
		postStock(
			admin,
			entry.id,
			{ clientOpId: randomUUID(), note: 'Koreksi', recipientUserId: staff.id },
			true
		);
	await expect(undo()).rejects.toMatchObject({ status: 409 });
	await reverse(issued.id);
	await expect(reverse(issued.id)).rejects.toMatchObject({ status: 409 });
	await undo();
	await reconcile(id);
	for (const sql of [
		'DELETE FROM "ConsumableStockTx"',
		'UPDATE "ConsumableStockTx" SET quantity=1',
		'TRUNCATE "ConsumableStockTx"'
	])
		await expect(prisma.$executeRawUnsafe(sql)).rejects.toThrow(/append-only/);
});
it('melarang saldo langsung, perubahan satuan dan nonaktif dengan stok', async () => {
	const id = await item();
	await incoming(id);
	for (const edit of [{ unit: 'dus' }, { isActive: false }, { stock: 77 }])
		await expect(saveConsumable(admin, id, { version: 1, ...edit })).rejects.toThrow();
	const row = await read(id);
	await expect(
		prisma.consumableItem.create({
			data: { sku: ' ' + row.sku.toLowerCase(), name: 'Test', unit: 'unit' }
		})
	).rejects.toThrow();
});
it('memastikan tiket sesuai dan upgrade atomik, koreksi tetap tersedia setelah penutupan', async () => {
	const id = await item();
	await incoming(id);
	const asset = await prisma.asset.create({
		data: {
			name: 'Laptop',
			code: randomUUID(),
			qrToken: randomUUID(),
			category: { create: { name: randomUUID() } }
		}
	});
	const maintenance = await prisma.maintenanceTicket.create({
		data: { assetId: asset.id, openedById: admin.id, problem: 'Upgrade' }
	});
	const support = await prisma.supportTicket.create({
		data: {
			code: randomUUID(),
			category: { create: { name: randomUUID() } },
			title: 'Tiket',
			description: 'Upgrade',
			firstRespondDueAt: new Date(),
			resolveDueAt: new Date(),
			asset: { connect: { id: asset.id } }
		}
	});
	const payload = {
		...outgoing(),
		assetId: asset.id,
		supportTicketId: support.id,
		maintenanceTicketId: maintenance.id
	};
	await expect(postStock(staff, id, payload)).rejects.toMatchObject({ status: 400 });
	await prisma.supportTicket.update({
		where: { id: support.id },
		data: { maintenanceTicketId: maintenance.id }
	});
	await expect(postStock(staff, id, { ...payload, assetId: randomUUID() })).rejects.toMatchObject({
		status: 400
	});
	const upgrade = { ramGb: 16, version: asset.version };
	await expect(postStock(staff, id, { ...payload, upgrade })).rejects.toMatchObject({
		status: 403
	});
	await expect(
		postStock(admin, id, { ...payload, upgrade: { ...upgrade, version: 99 } })
	).rejects.toMatchObject({ status: 409 });
	expect((await read(id)).stock).toBe(1);
	await reconcile(id);
	const row = await postStock(admin, id, { ...payload, upgrade });
	expect(await prisma.asset.findUnique({ where: { id: asset.id } })).toMatchObject({
		ramGb: 16,
		version: asset.version + 1
	});
	expect(
		await prisma.auditLog.findFirst({ where: { entityId: asset.id, action: 'ASSET_SPEC_CHANGED' } })
	).toMatchObject({ after: { stockTransactionId: row.transaction.id } });
	await prisma.supportTicket.update({ where: { id: support.id }, data: { status: 'CLOSED' } });
	await reverse(row.transaction.id);
	await expect(
		postStock(staff, id, { ...payload, clientOpId: randomUUID() })
	).rejects.toMatchObject({ status: 409 });
	await reconcile(id);
});
it('LOW_STOCK per periode, menolak lease usang dan mengisolasi kegagalan kanal', async () => {
	vi.stubEnv('TELEGRAM_IT_GROUP_CHAT_ID', 'test');
	const id = await item(2);
	const where = { eventType: 'LOW_STOCK', dedupeKey: { startsWith: 'LOW_STOCK:' + id + ':' } };
	const count = () => prisma.notificationDelivery.count({ where });
	expect(await count()).toBe(4);
	await incoming(id, 3);
	await postStock(staff, id, outgoing());
	await postStock(staff, id, outgoing());
	expect(await count()).toBe(8);
	await incoming(id, 3);
	await postStock(staff, id, outgoing(2));
	expect(await count()).toBe(12);
	const send = vi.fn(async () => new Response('unavailable', { status: 503 }));
	const options = {
		itemIds: [id],
		notifyOptions: { fetchFn: send, config: { telegramBotToken: 'test', whatsappWebhookUrl: '' } }
	};
	await Promise.all([runLowStockJob(options), runLowStockJob(options)]);
	expect(send).toHaveBeenCalledTimes(1);
	expect(await prisma.notificationDelivery.count({ where: { ...where, status: 'SENT' } })).toBe(2);
	expect(await prisma.notificationDelivery.count({ where: { ...where, status: 'FAILED' } })).toBe(
		1
	);
	expect(await prisma.auditLog.count({ where: { action: 'LOW_STOCK_DELIVERY_FAILED' } })).toBe(1);
	expect(
		(await listConsumables(staff, { lowStock: 'true', search: (await read(id)).sku })).items
	).toHaveLength(1);
	await reconcile(id);
});
it('ambang baru dan reaktivasi memicu peringatan', async () => {
	const id = await item();
	await incoming(id);
	await saveConsumable(admin, id, { version: 1, minStock: 1 });
	await postStock(staff, id, outgoing());
	await saveConsumable(admin, id, { version: 3, isActive: false });
	await saveConsumable(admin, id, { version: 4, isActive: true });
	expect(await prisma.auditLog.count({ where: { entityId: id, action: 'LOW_STOCK_QUEUED' } })).toBe(
		3
	);
});
it('GiST, CIDR kanonis, gateway dan batas host dijaga langsung di PostgreSQL', async () => {
	const id = await network('192.168.0.0/24', '192.168.0.1');
	for (const cidr of ['192.168.0.128/25', '10.1.1.1/24', '10.0.0.0/31', '::/8', '10.0.0.0/7'])
		await expect(prisma.networkSubnet.create({ data: { cidr, name: 'Test' } })).rejects.toThrow();
	await expect(saveSubnet(admin, id, { cidr: '192.168.0.0/25' })).rejects.toThrow();
	for (const gateway of ['192.168.0.255', '192.168.0.1/32', '192.168.1.1'])
		await expect(
			prisma.networkSubnet.update({ where: { id }, data: { gateway } })
		).rejects.toThrow();
	for (const ip of [
		'192.168.0.0',
		'192.168.0.255',
		'192.168.0.1',
		'192.168.1.2',
		'192.168.0.2/32',
		'192.168.0.02',
		'::1'
	]) {
		await expect(prisma.networkAllocation.create({ data: device(id, ip) })).rejects.toThrow();
		await expect(saveAllocation(admin, null, device(id, ip))).rejects.toThrow();
	}
	await saveAllocation(admin, null, device(id, '192.168.0.2'));
	for (const data of [{ isActive: false }, { gateway: '192.168.0.2' }]) {
		await expect(saveSubnet(admin, id, data)).rejects.toMatchObject({ status: 409 });
		await expect(prisma.networkSubnet.update({ where: { id }, data })).rejects.toThrow();
	}
});
it('saran /8 terbatas, urut dan melewati gateway serta alamat aktif', async () => {
	const id = await network('10.0.0.0/8', '10.0.0.2');
	await saveAllocation(admin, null, device(id, '10.0.0.1'));
	const start = performance.now();
	expect((await freeIps(staff, id, { limit: 3 })).items).toEqual([
		'10.0.0.3',
		'10.0.0.4',
		'10.0.0.5'
	]);
	expect(performance.now() - start).toBeLessThan(1000);
	await expect(freeIps(staff, id, { limit: 101 })).rejects.toThrow();
});
it('balapan IP melalui API dan SQL langsung hanya punya satu pemenang', async () => {
	const id = await network('172.16.0.0/24');
	const data = device(id, '172.16.0.10');
	const api = await Promise.allSettled([admin, other].map((a) => allocate(event('', a, data))));
	expect(api.map((r) => (r.status === 'fulfilled' ? r.value.status : 0)).sort()).toEqual([
		200, 409
	]);
	const sql = await Promise.allSettled(
		[1, 2].map(
			() =>
				prisma.$executeRaw`INSERT INTO "NetworkAllocation"(id,"subnetId","ipAddress","deviceType",label,"updatedAt") VALUES (${randomUUID()},${id},'172.16.0.11','AP','AP',now())`
		)
	);
	expect(sql.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
});
it('perpindahan lintas subnet, riwayat, metadata dan pemakaian ulang', async () => {
	const a = await network('172.20.0.0/30'),
		b = await network('172.20.1.0/30');
	const data = device(a, '172.20.0.1');
	for (const bad of [{ password: 'x' }, { ssid: 'x' }, { channel: 1 }])
		await expect(saveAllocation(admin, null, { ...data, ...bad })).rejects.toThrow();
	const old = (await saveAllocation(admin, null, data)).allocation;
	await saveAllocation(admin, old.id, { label: 'Nama baru' });
	const next = (await saveAllocation(admin, old.id, { subnetId: b, ipAddress: '172.20.1.1' }))
		.allocation;
	expect(next.id).not.toBe(old.id);
	expect(
		(await prisma.networkAllocation.findUniqueOrThrow({ where: { id: old.id } })).releasedAt
	).toBeTruthy();
	await saveAllocation(admin, null, data);
	await saveAllocation(admin, next.id, {}, true);
	expect((await freeIps(staff, b)).items).toEqual(['172.20.1.1', '172.20.1.2']);
	await saveSubnet(admin, b, { isActive: false });
	await expect(
		prisma.networkAllocation.create({ data: device(b, '172.20.1.1') })
	).rejects.toThrow();
});

it('handler stok, riwayat per departemen, koreksi, status job dan notifikasi', async () => {
	const api = await import('../src/routes/api/v1/consumables/+server');
	const journal = await import('../src/routes/api/v1/consumables/[id]/transactions/+server');
	const undo = await import('../src/routes/api/v1/consumable-transactions/[id]/reverse/+server');
	const notifications = await import('../src/routes/api/v1/admin/notifications/+server');
	const jobs = await import('../src/routes/api/v1/admin/jobs/+server');
	const department = await prisma.department.create({
		data: { name: 'Keuangan', code: randomUUID() }
	});
	const sku = randomUUID();
	const result = await api.POST(event('', admin, { name: 'Toner', sku, unit: 'buah' }));
	expect(result.status).toBe(200);
	const { item: row } = await result.json();
	const id = row.id;
	const data = { clientOpId: randomUUID(), quantity: 2, direction: 'IN' };
	expect((await journal.POST(event(id, admin, data))).status).toBe(200);
	const post = { ...outgoing(), departmentId: department.id };
	const response = await journal.POST(event(id, staff, post));
	expect(response.status).toBe(200);
	const { transaction } = await response.json();
	expect(transaction.balanceAfter).toBe(1);
	const filter = '?departmentId=' + department.id;
	expect((await (await api.GET(event('', staff, undefined, filter))).json()).items).toHaveLength(1);
	const history = await journal.GET(event(id, staff, undefined, filter));
	expect(history.headers.get('cache-control')).toContain('no-store');
	expect((await history.json()).items).toMatchObject([{ id: transaction.id, actorId: staff.id }]);
	expect(
		(await undo.POST(event(transaction.id, admin, { clientOpId: randomUUID(), note: 'Koreksi' })))
			.status
	).toBe(200);
	await prisma.department.update({ where: { id: department.id }, data: { isActive: false } });
	expect((await journal.POST(event(id, staff, { ...post, clientOpId: randomUUID() }))).status).toBe(
		400
	);
	await reconcile(id);
	expect(
		(await (await notifications.GET(event('', admin, undefined, '?eventType=LOW_STOCK'))).json())
			.items[0].eventType
	).toBe('LOW_STOCK');
	// Hindari pengiriman ke jaringan asli walau lingkungan lokal memiliki konfigurasi kanal.
	vi.stubGlobal(
		'fetch',
		vi.fn(async () => new Response('ok'))
	);
	vi.stubEnv('TELEGRAM_BOT_TOKEN', '');
	vi.stubEnv('WHATSAPP_WEBHOOK_URL', '');
	expect(
		(await (await jobs.POST(event('', admin, { jobName: 'LOW_STOCK' }))).json()).results.LOW_STOCK
			.ok
	).toBe(true);
	expect(
		(await (await jobs.GET(event('', admin, undefined, '?jobName=LOW_STOCK'))).json()).items[0]
			.jobName
	).toBe('LOW_STOCK');
});
it('handler IPAM memfilter VLAN dan riwayat, menolak konflik tanpa kehilangan IP awal', async () => {
	const api = await import('../src/routes/api/v1/network/allocations/+server');
	const detail = await import('../src/routes/api/v1/network/allocations/[id]/+server');
	const release = await import('../src/routes/api/v1/network/allocations/[id]/release/+server');
	const subnets = await import('../src/routes/api/v1/network/subnets/+server');
	const { subnet } = await (
		await subnets.POST(event('', admin, { name: 'Kamera', cidr: '172.30.0.0/24', vlanId: 123 }))
	).json();
	const first = device(subnet.id, '172.30.0.10');
	const { allocation } = await (
		await allocate(event('', admin, { ...first, deviceType: 'CCTV', nvrRef: 'Pusat', channel: 2 }))
	).json();
	await allocate(event('', admin, device(subnet.id, '172.30.0.11')));
	const { id } = allocation;
	expect((await detail.PATCH(event(id, admin, { ipAddress: '172.30.0.11' }))).status).toBe(409);
	expect((await (await detail.GET(event(id, staff))).json()).allocation).toMatchObject({
		ipAddress: first.ipAddress,
		releasedAt: null
	});
	const list = async (released: boolean) =>
		(
			await (
				await api.GET(
					event('', staff, undefined, '?vlanId=123&deviceType=CCTV&released=' + released)
				)
			).json()
		).items;
	expect(await list(false)).toHaveLength(1);
	expect((await release.POST(event(id, admin))).status).toBe(200);
	expect(await list(false)).toHaveLength(0);
	expect(await list(true)).toHaveLength(1);
});
it('rollback jurnal, saldo dan peringatan saat audit ditolak', async () => {
	const id = await item();
	await incoming(id);
	await prisma.$executeRawUnsafe(
		`ALTER TABLE "AuditLog" ADD CONSTRAINT stop_stock CHECK(action <> 'LOW_STOCK_QUEUED') NOT VALID`
	);
	try {
		await expect(postStock(staff, id, outgoing())).rejects.toThrow();
		expect((await read(id)).stock).toBe(1);
		expect(
			await prisma.notificationDelivery.count({
				where: { dedupeKey: { startsWith: 'LOW_STOCK:' + id + ':' } }
			})
		).toBe(4);
		await reconcile(id);
	} finally {
		await prisma.$executeRawUnsafe('ALTER TABLE "AuditLog" DROP CONSTRAINT stop_stock');
	}
});
