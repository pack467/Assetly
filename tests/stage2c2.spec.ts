import { logger } from '../src/lib/server/logger';
import { POST as triggerJob } from '../src/routes/api/v1/admin/jobs/+server';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { execSync } from 'node:child_process';
import { randomUUID as uuid } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { prisma } from '../src/lib/server/db';
import { can, type PolicyUser } from '../src/lib/server/policy';
import {
	createContract,
	patchContract,
	getContract,
	renewContract,
	assignSeat,
	releaseSeat,
	deviceSeats
} from '../src/lib/server/services/licenseService';
import { licenseCalendar } from '../src/lib/server/services/licenseCalendar';
import { updateUser } from '../src/lib/server/services/userService';
import { buildReportDataset } from '../src/lib/server/services/reportService';
import {
	runLicenseExpiryJob,
	deliverLicenseQueue
} from '../src/lib/server/services/warrantyService';
import { dispatchNotification, deliveryPrefixes } from '../src/lib/server/notify';
import { stripErrorDetailsFields } from '../src/lib/server/vaultRedaction';
import { mapAssetRecordDto } from '../src/lib/server/dto';
import * as contracts from '../src/routes/api/v1/license-contracts/+server';
import * as detail from '../src/routes/api/v1/license-contracts/[id]/+server';
import * as seats from '../src/routes/api/v1/license-contracts/[id]/seats/+server';
import { POST as renew } from '../src/routes/api/v1/license-contracts/[id]/renew/+server';
import { POST as release } from '../src/routes/api/v1/license-seats/[id]/release/+server';
import { GET as assets } from '../src/routes/api/v1/assets/+server';
import { GET as me } from '../src/routes/api/v1/auth/me/+server';
import { GET as notifications } from '../src/routes/api/v1/admin/notifications/+server';
import { getAssetScanInfo } from '../src/lib/server/services/assetService';
import { mapAssetScanResponseDto } from '../src/lib/server/dto';
const isolated = vi.hoisted(() => {
	const url = new URL(process.env.DATABASE_URL!);
	const schema = 'license_2c2_' + crypto.randomUUID().replaceAll('-', '');
	url.searchParams.set('schema', schema);
	return { url: url.toString(), schema };
});
vi.mock('../src/lib/server/db', async () => {
	const { PrismaClient: Client } = await import('@prisma/client');
	return { prisma: new Client({ datasourceUrl: isolated.url, log: [] }) };
});
const other = new PrismaClient({ datasourceUrl: isolated.url, log: [] });
const person = (role: PolicyUser['role']) => ({ id: uuid(), role, isActive: true });
const admin = person('ADMIN'),
	second = person('ADMIN'),
	officer = person('OFFICER'),
	a = person('BORROWER'),
	b = person('BORROWER'),
	leaver = person('BORROWER');
const assetId = uuid(),
	qrToken = uuid();
function event(user: PolicyUser, id = '', body: unknown = {}) {
	const url = new URL('https://test.invalid/api/v1/test');
	return {
		url,
		params: { id },
		locals: { user },
		getClientAddress: () => '127.0.0.1',
		request: new Request(url, { method: 'POST', body: JSON.stringify(body) })
	} as never;
}
beforeAll(async () => {
	execSync(
		process.platform === 'win32' ? 'npx.cmd prisma migrate deploy' : 'npx prisma migrate deploy',
		{ env: { ...process.env, DATABASE_URL: isolated.url }, stdio: 'pipe' }
	);
	expect(await prisma.$queryRawUnsafe('SELECT current_schema() AS name')).toEqual([
		{ name: isolated.schema }
	]);
	await prisma.user.createMany({
		data: [admin, second, officer, a, b, leaver].map((p) => ({
			...p,
			name: p.role,
			passwordHash: 'test',
			email: p.id + '@itam.invalid'
		}))
	});
	await prisma.asset.create({
		data: {
			id: assetId,
			code: 'AST-9090',
			qrToken,
			name: 'Laptop',
			category: { create: { name: 'PC' } }
		}
	});
}, 90000);
afterAll(async () => {
	await other.$disconnect();
	if (/^license_2c2_[a-f0-9]{32}$/.test(isolated.schema))
		await prisma.$executeRawUnsafe('DROP SCHEMA IF EXISTS "' + isolated.schema + '" CASCADE');
	await prisma.$disconnect();
});
let seq = 0;
const op = () => ({ clientOpId: uuid() });
const input = () => ({
	...op(),
	code: 'LIC-' + ++seq,
	kind: 'SOFTWARE',
	seatLimit: 1,
	name: 'Office'
});
const create = async (fields: object = {}) =>
	(await createContract(admin, { ...input(), ...fields })).id;
const grant = (id: string, userId: string, actor = admin) =>
	assignSeat(actor, id, { ...op(), userId });
const free = (id: string) => releaseSeat(admin, id, { ...op(), releaseReason: 'Pindah perangkat' });
const read = async (id: string) => (await getContract(admin, id)).contract;
function wins(results: PromiseSettledResult<unknown>[]) {
	return results.filter((r) => r.status === 'fulfilled').length;
}
it('ADMIN can filter, inspect history, renew and trigger a job with no due deliveries', async () => {
	const id = await create({
		name: 'Hosting kantor',
		kind: 'HOSTING',
		expiresOn: '2199-01-01',
		seatLimit: null
	});
	const req = event(admin) as { url: URL };
	req.url.searchParams.set('kind', 'HOSTING');
	req.url.searchParams.set('window', 'UPCOMING');
	const result = await (await contracts.GET(req as never)).json();
	expect(result.items.map((r: { id: string }) => r.id)).toContain(id);
	expect(result.summary).toHaveProperty('H-0');
	expect((await detail.PATCH(event(admin, id, { version: 0, name: 'Hosting pusat' }))).status).toBe(
		200
	);
	expect(
		(await renew(event(admin, id, { ...op(), version: 1, expiresOn: '2199-02-01' }))).status
	).toBe(200);
	expect((await (await detail.GET(event(admin, id))).json()).contract.version).toBe(2);
	const software = await create();
	const allocated = await seats.POST(event(admin, software, { ...op(), userId: a.id }));
	expect(allocated.status).toBe(201);
	const issued = await allocated.json();
	expect(
		(await release(event(admin, issued.id, { ...op(), releaseReason: 'Selesai' }))).status
	).toBe(200);
	const history = await (await seats.GET(event(admin, software))).json();
	expect(history.items[0].releaseReason).toBe('Selesai');
	const run = await (await triggerJob(event(admin, '', { jobName: 'LICENSE_EXPIRY' }))).json();
	expect(run.results.LICENSE_EXPIRY).toMatchObject({ ok: true, summary: { queued: 0 } });
});

it('requires a positively active ADMIN on all eight operations before parsing', async () => {
	for (const action of [
		'license:manage',
		'license:read',
		'license:assign',
		'license:release'
	] as const) {
		expect(can(admin, action)).toBe(true);
		expect(can({ ...admin, isActive: undefined }, action)).toBe(false);
		expect(can({ ...admin, isActive: false }, action)).toBe(false);
	}
	for (const actor of [officer, a])
		for (const handler of [
			contracts.GET,
			contracts.POST,
			detail.GET,
			detail.PATCH,
			renew,
			seats.GET,
			seats.POST,
			release,
			notifications
		]) {
			expect((await handler(event(actor))).status).toBe(403);
		}
});
it('K4 rejects unknown fields, serials, PEM and opaque secrets without echo or persistence', async () => {
	const log = vi.spyOn(logger, 'error').mockImplementation(() => {});
	try {
		const fixture = input();
		for (const secret of [
			'ABCDE-12345-FGHIJ-67890-KLMNO',
			'-----BEGIN PRIVATE KEY-----',
			'J8bghQ0mH6LdVnRc2kX9gPi4V6op'
		]) {
			for (const key of [
				'productKey',
				'licenseKey',
				'activationCode',
				'secret',
				'privateKey',
				'password',
				'token',
				'referenceNo',
				'name',
				'code'
			]) {
				const res = await contracts.POST(event(admin, '', { ...fixture, [key]: secret }));
				expect(res.status).toBe(400);
				const data = await res.json();
				expect(data.error.code).toBe('VALIDATION_ERROR');
				expect(JSON.stringify(data)).not.toContain(secret);
			}
			expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
			expect(JSON.stringify(await prisma.auditLog.findMany())).not.toContain(secret);
		}
		expect(await prisma.operation2C.count({ where: { clientOpId: fixture.clientOpId } })).toBe(0);
	} finally {
		log.mockRestore();
	}
});
it('validates targets, vendor changes, periods, renewal versions and operation replays', async () => {
	const v = await prisma.vendor.create({ data: { code: 'V', name: 'Vendor' } });
	const body = { ...input(), vendorId: v.id };
	const created = await contracts.POST(event(admin, '', body));
	expect(created.status).toBe(201);
	const { id } = await created.json();
	expect(await createContract(admin, body)).toMatchObject({ id, idempotentReplay: true });
	await expect(createContract(admin, { ...body, name: 'Other' })).rejects.toMatchObject({
		status: 409
	});
	await prisma.vendor.update({ where: { id: v.id }, data: { isActive: false } });
	await expect(create({ vendorId: v.id })).rejects.toMatchObject({ status: 400 });
	await patchContract(admin, id, { version: 0, vendorId: v.id, referenceNo: 'PO/01' });
	await expect(patchContract(admin, id, { version: 0, name: 'Stale' })).rejects.toMatchObject({
		status: 409
	});
	await expect(
		patchContract(admin, id, { version: 1, expiresOn: '2099-01-01' })
	).rejects.toMatchObject({ status: 400 });
	expect(await read(id)).toMatchObject({ version: 1, renewalVersion: 0 });
	for (const target of [{}, { assetId, userId: a.id }])
		await expect(assignSeat(admin, id, { ...op(), ...target })).rejects.toMatchObject({
			status: 400
		});
	for (const data of [
		{ expiresOn: '2000-01-01' },
		{ startsOn: '2099-01-01' },
		{ isActive: false },
		{ kind: 'SSL', seatLimit: null, expiresOn: '2099-01-01' }
	])
		await expect(grant(await create(data), a.id)).rejects.toMatchObject({ status: 409 });
	const assign = { ...op(), userId: a.id };
	const seat = await assignSeat(admin, id, assign);
	expect(await assignSeat(admin, id, assign)).toMatchObject({
		id: seat.id,
		idempotentReplay: true
	});
	await expect(updateUser(admin, a.id, { isActive: false })).rejects.toMatchObject({
		code: 'USER_HOLDS_ASSETS',
		status: 409
	});
	await prisma.licenseContract.update({
		where: { id },
		data: { expiresOn: new Date('2000-01-01') }
	});
	expect((await read(id)).used).toBe(1);
	const rel = { ...op(), releaseReason: 'Berakhir' };
	await releaseSeat(admin, seat.id, rel);
	expect((await releaseSeat(admin, seat.id, rel)).idempotentReplay).toBe(true);
	await expect(free(seat.id)).rejects.toMatchObject({ status: 409 });
});
it('serializes last seat, duplicates, release vs allocation, quota cut and disable', async () => {
	const id = await create();
	expect(wins(await Promise.allSettled([grant(id, a.id), grant(id, b.id, second)]))).toBe(1);
	const allocated = await prisma.licenseSeatAssignment.findFirstOrThrow({
		where: { contractId: id }
	});
	const otherTarget = allocated.userId === a.id ? b.id : a.id;
	const race = await Promise.allSettled([free(allocated.id), grant(id, otherTarget, second)]);
	expect(race[0].status).toBe('fulfilled');
	expect((await read(id)).used).toBe(wins(race) - 1);
	const dup = await create({ seatLimit: 2 });
	expect(wins(await Promise.allSettled([grant(dup, a.id), grant(dup, a.id, second)]))).toBe(1);
	expect(
		wins(
			await Promise.allSettled([
				patchContract(admin, dup, { version: 0, seatLimit: 1 }),
				grant(dup, b.id, second)
			])
		)
	).toBe(1);
	expect((await read(dup)).remaining).toBe(0);
	const personal = await create();
	expect(
		wins(
			await Promise.allSettled([
				grant(personal, leaver.id),
				updateUser(second, leaver.id, { isActive: false })
			])
		)
	).toBe(1);
	const target = await prisma.user.findUniqueOrThrow({ where: { id: leaver.id } });
	expect((await read(personal)).used).toBe(target.isActive ? 1 : 0);
});
it('enforces quota and immutable history on two independent SQL connections', async () => {
	const insert = (client: PrismaClient, id: string, uid: string) =>
		client.$executeRaw`INSERT INTO "LicenseSeatAssignment" (id,"contractId","userId","assignedById","assignedAt") VALUES (${uuid()},${id},${uid},${admin.id},CURRENT_TIMESTAMP AT TIME ZONE 'UTC')`;
	const id = await create();
	expect(wins(await Promise.allSettled([insert(prisma, id, a.id), insert(other, id, b.id)]))).toBe(
		1
	);
	const row = await prisma.licenseSeatAssignment.findFirstOrThrow({ where: { contractId: id } });
	await expect(
		other.$executeRaw`UPDATE "LicenseSeatAssignment" SET "assignedById"=${second.id} WHERE id=${row.id}`
	).rejects.toThrow();
	await expect(
		other.$executeRaw`UPDATE "LicenseContract" SET "isActive"=false WHERE id=${id}`
	).rejects.toThrow();
	await free(row.id);
	await expect(
		other.$executeRaw`UPDATE "LicenseSeatAssignment" SET "releasedAt"=NULL,"releasedById"=NULL,"releaseReason"=NULL WHERE id=${row.id}`
	).rejects.toThrow();
	const cut = await create({ seatLimit: 2 });
	await insert(prisma, cut, a.id);
	expect(
		wins(
			await Promise.allSettled([
				insert(prisma, cut, b.id),
				other.$executeRaw`UPDATE "LicenseContract" SET "seatLimit"=1 WHERE id=${cut}`
			])
		)
	).toBe(1);
	expect((await read(cut)).remaining).toBe(0);
	for (const sql of [
		'DELETE FROM "LicenseSeatAssignment"',
		'DELETE FROM "LicenseContract"',
		'TRUNCATE "LicenseContract","LicenseSeatAssignment"'
	])
		await expect(other.$executeRawUnsafe(sql)).rejects.toThrow();
});
it('keeps device seats private and releasable after loss or retirement', async () => {
	const marker = 'CANARY-PRIVATE-CONTRACT';
	const id = await create({ name: marker });
	const seat = await assignSeat(admin, id, { ...op(), assetId });
	expect(JSON.stringify(await deviceSeats(admin, [assetId]))).toContain(marker);
	const injection = {
		licenseSeats: [{ contract: { name: marker } }],
		referenceNo: marker,
		licenseContracts: [marker],
		contractId: marker
	};
	for (const viewer of [a, officer]) {
		const values = [
			await (await assets(event(viewer))).json(),
			await (await me(event({ ...viewer, ...injection }))).json(),
			mapAssetScanResponseDto(viewer, await getAssetScanInfo(viewer, { qrToken })),
			mapAssetRecordDto(viewer, { ...injection, name: 'PC' }),
			stripErrorDetailsFields({ nested: [injection] })
		];
		expect(JSON.stringify(values)).not.toContain(marker);
	}
	expect(
		JSON.stringify(
			await buildReportDataset(admin, 'assets', { format: 'json', page: 1, pageSize: 20 })
		)
	).not.toContain(marker);
	for (const status of ['LOST', 'RETIRED'] as const) {
		await prisma.asset.update({ where: { id: assetId }, data: { status } });
		await expect(assignSeat(admin, await create(), { ...op(), assetId })).rejects.toMatchObject({
			status: 409
		});
	}
	await free(seat.id);
	expect((await read(id)).remaining).toBe(1);
});

const cfg = {
	telegramBotToken: 'stub',
	telegramDefaultChatId: 'team',
	whatsappWebhookUrl: 'https://example.invalid',
	supervisorContact: 'group',
	whatsappWebhookSecret: ''
};
const offline = {
	...cfg,
	telegramBotToken: '',
	telegramDefaultChatId: '',
	whatsappWebhookUrl: '',
	supervisorContact: ''
};
const at = (days: number) => new Date(Date.UTC(2028, 1, 29 - days));
const keyFor = (id: string) => ({ startsWith: 'LICENSE_EXPIRY:' + id + ':' });
it('uses calendar days at Jakarta midnight including leap day and exact tier boundaries', () => {
	for (const [n, tier] of [
		[31, undefined],
		[30, 'H-30'],
		[15, 'H-30'],
		[14, 'H-14'],
		[8, 'H-14'],
		[7, 'H-7'],
		[1, 'H-7'],
		[0, 'H-0'],
		[-1, undefined]
	] as const)
		expect(licenseCalendar(at(n)).tier(at(0))).toBe(tier);
	expect(licenseCalendar(new Date('2028-02-28T16:59:59Z')).tier(at(0))).toBe('H-7');
	expect(licenseCalendar(new Date('2028-02-28T17:00:00Z')).tier(at(0))).toBe('H-0');
	expect(licenseCalendar(at(0)).tier(null)).toBeNull();
});
it('parallel startup H-9, catch-up, renew and dedupe per tier and destination', async () => {
	const id = await create({ expiresOn: '2028-02-29' });
	const fetchFn = vi.fn(async () => new Response('ok'));
	const options = { contractIds: [id], now: at(9), notifyOptions: { config: cfg, fetchFn } };
	const runs = await Promise.all([runLicenseExpiryJob(options), runLicenseExpiryJob(options)]);
	expect(runs.every((r) => r.ok)).toBe(true);
	expect(runs[0].summary.queued + runs[1].summary.queued).toBe(4);
	expect(fetchFn).toHaveBeenCalledTimes(2);
	const stored = await prisma.notificationDelivery.findMany({ where: { dedupeKey: keyFor(id) } });
	expect(
		stored.every(
			(r) => r.dedupeKey.includes(':0:2028-02-29:H-14:') && r.status === 'SENT' && r.attempts === 1
		)
	).toBe(true);
	await patchContract(admin, id, { version: 0, name: 'Office Plus', referenceNo: 'PO123' });
	expect((await runLicenseExpiryJob({ ...options, now: at(8) })).summary.queued).toBe(0);
	expect((await runLicenseExpiryJob({ ...options, now: at(7) })).summary.queued).toBe(4);
	const payload = { ...op(), version: 1, expiresOn: '2028-03-01' };
	await renewContract(admin, id, payload);
	expect((await renewContract(admin, id, payload)).idempotentReplay).toBe(true);
	expect(await read(id)).toMatchObject({ version: 2, renewalVersion: 1 });
	expect((await runLicenseExpiryJob({ ...options, now: at(7) })).summary.queued).toBe(4);
	expect(await prisma.auditLog.count({ where: { action: 'LICENSE_RENEWED', entityId: id } })).toBe(
		1
	);
	expect(
		await prisma.auditLog.count({ where: { action: 'LICENSE_REMINDER_QUEUED', entityId: id } })
	).toBe(3);
});
it('skips unconfigured channels, invalid recipients, stale periods and destinations', async () => {
	const id = await create({ expiresOn: '2028-02-29' });
	const options = { contractIds: [id], now: at(8), notifyOptions: { config: offline } };
	expect((await runLicenseExpiryJob(options)).summary.skipped).toBe(2);
	const key = keyFor(id);
	const reset = () =>
		prisma.notificationDelivery.updateMany({
			where: { dedupeKey: key },
			data: { status: 'PENDING', attempts: 0, sentAt: null }
		});
	await reset();
	await prisma.user.update({ where: { id: second.id }, data: { role: 'OFFICER' } });
	try {
		expect(
			(await deliverLicenseQueue({ ...options, notifyOptions: { config: cfg, fetchFn: vi.fn() } }))
				.skipped
		).toBe(3);
	} finally {
		await prisma.user.update({ where: { id: second.id }, data: { role: 'ADMIN' } });
	}
	await reset();
	expect((await deliverLicenseQueue({ ...options, now: at(7) })).skipped).toBe(4);
	await reset();
	await renewContract(admin, id, { ...op(), version: 0, expiresOn: '2028-03-01' });
	expect((await deliverLicenseQueue(options)).skipped).toBe(4);
	expect(
		await prisma.auditLog.count({ where: { action: 'LICENSE_DELIVERY_SKIPPED' } })
	).toBeGreaterThanOrEqual(13);
});
it('two workers honor 60s leases, backoff, stale claims and third-attempt crash', async () => {
	const id = await create({ expiresOn: '2028-02-29' });
	const fetchFn = vi.fn(async () => new Response('retry', { status: 503 }));
	const opts = { contractIds: [id], now: at(0), notifyOptions: { config: cfg, fetchFn } };
	const go = (minutes: number) =>
		deliverLicenseQueue({ ...opts, now: new Date(at(0).getTime() + minutes * 60000) });
	const telegram = () =>
		prisma.notificationDelivery.findFirstOrThrow({
			where: { dedupeKey: keyFor(id), channel: 'TELEGRAM' }
		});
	await runLicenseExpiryJob(opts);
	const row = await telegram();
	expect(row.nextAttemptAt?.getTime()).toBe(+at(0) + 900000);
	await go(14);
	expect(fetchFn).toHaveBeenCalledTimes(2);
	await Promise.all([go(15), go(15)]);
	expect(fetchFn).toHaveBeenCalledTimes(4);
	expect((await telegram()).nextAttemptAt?.getTime()).toBe(+at(0) + 2700000);
	await go(44);
	await go(45);
	await go(90);
	expect(fetchFn).toHaveBeenCalledTimes(6);
	expect(await telegram()).toMatchObject({ status: 'FAILED', attempts: 3, nextAttemptAt: null });
	const where = { id: row.id };
	await prisma.notificationDelivery.update({
		where,
		data: { claimId: 'expired', claimedUntil: at(0) }
	});
	await go(91);
	expect((await telegram()).claimId).toBeNull();
	const audit = await prisma.auditLog.findMany({ where: { entityId: row.id } });
	expect(audit.filter((e) => e.action === 'LICENSE_DELIVERY_RETRY')).toHaveLength(2);
	expect(JSON.stringify(audit)).toContain('CLAIM_EXPIRED');
	await prisma.notificationDelivery.update({
		where,
		data: { attempts: 1, claimId: 'old', claimedUntil: new Date(+at(0) + 60000) }
	});
	fetchFn.mockImplementation(async () => new Response('ok'));
	await go(0);
	expect(fetchFn).toHaveBeenCalledTimes(6);
	await Promise.all([go(1), go(1)]);
	await go(2);
	expect(fetchFn).toHaveBeenCalledTimes(7);
	expect((await telegram()).status).toBe('SENT');
	expect(
		await prisma.auditLog.count({ where: { entityId: row.id, action: 'LICENSE_DELIVERY_SENT' } })
	).toBe(1);
	await prisma.notificationDelivery.update({
		where,
		data: { status: 'PENDING', claimId: 'mine', sentAt: null }
	});
	await expect(
		dispatchNotification(row, {
			config: cfg,
			claim: { id: 'mine', maxAttempts: 3, now: at(0) },
			fetchFn: async () => {
				await other.notificationDelivery.update({ where, data: { claimId: 'new-owner' } });
				return new Response('ok');
			}
		})
	).rejects.toThrow();
	expect((await telegram()).claimId).toBe('new-owner');
	expect(deliveryPrefixes).toEqual({
		WARRANTY_EXPIRY: 'WARRANTY',
		LOW_STOCK: 'LOW_STOCK',
		LICENSE_EXPIRY: 'LICENSE'
	});
});

it('rolls back seat and Operation2C when audit fails', async () => {
	const id = await create();
	const command = { ...op(), userId: b.id };
	await prisma.$executeRawUnsafe(
		`ALTER TABLE "AuditLog" ADD CONSTRAINT reject_seat CHECK (action <> 'LICENSE_SEAT_ASSIGNED') NOT VALID`
	);
	try {
		await expect(assignSeat(admin, id, command)).rejects.toThrow();
		expect((await read(id)).used).toBe(0);
		expect(await prisma.operation2C.count({ where: { clientOpId: command.clientOpId } })).toBe(0);
	} finally {
		await prisma.$executeRawUnsafe('ALTER TABLE "AuditLog" DROP CONSTRAINT reject_seat');
	}
});
