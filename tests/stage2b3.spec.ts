import { beforeAll, afterAll, afterEach, it, expect, vi } from 'vitest';
import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { prisma } from '../src/lib/server/db';
import { can, type PolicyUser } from '../src/lib/server/policy';
import { mapMaintenanceTicketRecordDto, mapAssetScanResponseDto } from '../src/lib/server/dto';
import {
	startMaintenanceTicket as start,
	completeMaintenanceTicket as finish
} from '../src/lib/server/services/maintenanceService';
import { issueGatePass as issue, updateRma } from '../src/lib/server/services/rmaService';
import { assertEvidenceNotUsed } from '../src/lib/server/services/evidenceService';
import { POST as upload } from '../src/routes/api/v1/evidence/+server';
import { GET as detail } from '../src/routes/api/v1/evidence/[id]/+server';
import { GET as file } from '../src/routes/api/v1/evidence/[id]/file/+server';
import { GET as pdf } from '../src/routes/api/v1/gate-passes/[id]/pdf/+server';
import { GET, PATCH } from '../src/routes/api/v1/maintenance-tickets/[id]/rma/+server';
import { POST } from '../src/routes/api/v1/maintenance-tickets/[id]/gate-passes/+server';

const isolated = vi.hoisted(() => {
	const schema = 'rma_test_' + crypto.randomUUID().replaceAll('-', '');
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
const staff = { ...other, role: 'OFFICER' } as const;
const borrower = { ...other, role: 'BORROWER' } as const;
const vendorId = randomUUID();
const vendor = { handler: 'VENDOR', vendorId, claimType: 'WARRANTY' } as const;
const out = {
	direction: 'OUT',
	origin: 'Pabrik',
	destination: 'Bengkel',
	carrierName: 'Budi',
	carrierCompany: 'Kurir ABC'
};
const incoming = () => ({
	...out,
	direction: 'IN',
	origin: out.destination,
	destination: out.origin,
	carrierName: 'Dewi',
	returnedFromVendorAt: new Date().toISOString()
});
const repaired = { outcome: 'REPAIRED', result: 'Lulus uji fungsi' } as const;
const serial = 'SN0123456789'.repeat(13);
const name = 'LaptopPengujian'.repeat(10);
beforeAll(async () => {
	execSync(
		process.platform === 'win32' ? 'npx.cmd prisma migrate deploy' : 'npx prisma migrate deploy',
		{ env: { ...process.env, DATABASE_URL: isolated.url }, stdio: 'pipe' }
	);
	const [row] = await prisma.$queryRaw<{ name: string }[]>`SELECT current_schema() AS name`;
	expect(row.name).toBe(isolated.schema);
	await prisma.user.createMany({
		data: [admin, other].map((a) => ({
			...a,
			name: a.id,
			email: a.id + '@test.invalid',
			passwordHash: 'invalid'
		}))
	});
	await prisma.vendor.create({
		data: { id: vendorId, code: 'V1', name: 'Vendor Asli', phone: 'KONTAK-PRIVAT' }
	});
}, 60000);
afterAll(async () => {
	if (/^rma_test_[0-9a-f]{32}$/.test(isolated.schema))
		await prisma.$executeRawUnsafe('DROP SCHEMA IF EXISTS "' + isolated.schema + '" CASCADE');
	await prisma.$disconnect();
});

afterEach(() => vi.unstubAllEnvs());
async function make(running = true, serialNumber: string | null = serial + randomUUID()) {
	const asset = await prisma.asset.create({
		data: {
			code: randomUUID(),
			name,
			serialNumber,
			qrToken: randomUUID(),
			category: { create: { name: randomUUID() } }
		}
	});
	const { id } = await prisma.maintenanceTicket.create({
		data: { assetId: asset.id, openedById: admin.id, problem: 'Rusak' }
	});
	if (running) await start(admin, id, vendor);
	return { asset, id };
}
const event = (id: string, user: PolicyUser = admin, body?: unknown, path = '/') =>
	({
		params: { id },
		locals: { user },
		url: new URL(path, 'https://test.invalid'),
		request: new Request('https://test.invalid/', { method: 'POST', body: JSON.stringify(body) })
	}) as never;
const assetStatus = async (id: string) =>
	(await prisma.asset.findUniqueOrThrow({ where: { id } })).status;
const evidence = (
	userId: string = admin.id,
	purpose: 'MAINTENANCE' | 'RETURN' = 'MAINTENANCE',
	purgedAt: Date | null = null
) =>
	prisma.evidence.create({
		data: { userId, purpose, purgedAt, imageKey: randomUUID(), takenAtDevice: new Date() }
	});

it('mempertahankan jalur INTERNAL dan vendor legacy tanpa surat fiktif', async () => {
	for (const legacy of [false, true]) {
		const { id, asset } = await make(false);
		await start(admin, id, { handler: 'INTERNAL' });
		if (legacy)
			await prisma.maintenanceTicket.update({
				where: { id },
				data: { handler: 'VENDOR', vendorName: 'Vendor lama' }
			});
		expect((await finish(admin, id, repaired)).ticket.status).toBe('DONE');
		expect(await assetStatus(asset.id)).toBe('AVAILABLE');
		expect(await prisma.gatePass.count({ where: { ticketId: id } })).toBe(0);
	}
});

it('menolak vendor nonaktif, klaim kosong dan start saat pinjaman aktif BR-22', async () => {
	const { id, asset } = await make(false);
	const inactive = await prisma.vendor.create({
		data: { code: randomUUID(), name: 'Nonaktif', isActive: false }
	});
	await expect(start(admin, id, { ...vendor, vendorId: inactive.id })).rejects.toMatchObject({
		status: 400
	});
	await expect(start(admin, id, { handler: 'VENDOR', vendorId })).rejects.toMatchObject({
		status: 400
	});
	for (const status of ['BORROWED', 'PENDING_APPROVAL'] as const) {
		await prisma.asset.update({ where: { id: asset.id }, data: { status } });
		await expect(start(admin, id, vendor)).rejects.toMatchObject({ status: 409 });
	}
});

it('melindungi nota privat, kepemilikan, purpose, pemakaian tunggal dan retensi', async () => {
	const { id } = await make();
	for (const ev of [
		await evidence(other.id),
		await evidence(admin.id, 'RETURN'),
		await evidence(admin.id, 'MAINTENANCE', new Date())
	]) {
		await expect(updateRma(admin, id, { receiptEvidenceId: ev.id })).rejects.toThrow();
	}
	for (const captureSource of ['GALLERY', undefined])
		expect(
			(
				await upload(
					event(id, admin, {
						purpose: 'MAINTENANCE',
						captureSource,
						takenAtDevice: new Date().toISOString(),
						imageBase64: 'aGVsbG8='
					})
				)
			).status
		).toBe(400);
	const ev = await evidence();
	const res = await PATCH(
		event(id, admin, { receiptEvidenceId: ev.id, trackingNumber: 'RESI', cost: 0 })
	);
	expect(res.status).toBe(200);
	expect((await (await GET(event(id))).json()).ticket.cost).toBe(0);
	expect(await prisma.auditLog.count({ where: { entityId: id, action: 'RMA_UPDATED' } })).toBe(1);
	await expect(
		updateRma(admin, (await make()).id, { receiptEvidenceId: ev.id })
	).rejects.toMatchObject({ status: 409 });
	await expect(
		prisma.$transaction((tx) => assertEvidenceNotUsed(tx, [ev.id]))
	).rejects.toMatchObject({ status: 409 });
	const { signedUrl } = await (await detail(event(ev.id))).json();
	expect(signedUrl).toContain('sig=');
	for (const actor of [staff, borrower]) {
		for (const handler of [GET, PATCH, POST])
			expect((await handler(event(id, actor, out))).status).toBe(403);
		expect((await detail(event(ev.id, actor))).status).toBe(403);
		expect((await file(event(ev.id, actor, undefined, signedUrl))).status).toBe(403);
	}
	await prisma.evidence.update({ where: { id: ev.id }, data: { purgedAt: new Date() } });
	expect((await detail(event(ev.id))).status).toBe(404);
	expect((await file(event(ev.id, admin, undefined, signedUrl))).status).toBe(404);
});

it('membatasi ringkasan operasional secara eksplisit termasuk scan biasa', () => {
	const row = {
		status: 'IN_PROGRESS',
		vendorName: 'Vendor',
		problem: 'Kerusakan',
		cost: 12,
		costDetails: 'privat',
		receiptEvidenceId: 'foto',
		receiptEvidence: {},
		receiptSignedUrl: 'url',
		carrierName: 'nama',
		carrierCompany: 'kurir',
		trackingNumber: 'resi',
		gatePasses: [],
		vendor: { phone: 'hp' },
		rmaNumber: 'RMA',
		unknown: 'baru'
	};
	expect(mapMaintenanceTicketRecordDto(staff, row)).toEqual({
		status: row.status,
		vendorName: row.vendorName,
		problem: row.problem
	});
	for (const actor of [admin, staff, borrower, null]) {
		const scan = mapAssetScanResponseDto(actor, {
			activeLoanItem: null,
			asset: { activeMaintenance: row },
			activeMaintenance: row
		});
		expect(JSON.stringify(scan)).not.toMatch(
			/cost|receipt|carrier|tracking|gatePass|phone|rmaNumber|unknown/
		);
		if (!actor || actor === borrower)
			expect(scan.activeMaintenance).toEqual({ status: row.status });
	}
	for (const action of ['gate_pass:issue', 'gate_pass:document'] as const) {
		expect(can(admin, action)).toBe(true);
		expect(can({ ...admin, isActive: false }, action)).toBe(false);
	}
});

it('menegakkan serial, urutan OUT/IN, waktu, biaya nol dan nomor RMA', async () => {
	const { id, asset } = await make(true, ' ');
	await expect(issue(admin, id, out)).rejects.toMatchObject({ status: 400 });
	await prisma.asset.update({ where: { id: asset.id }, data: { serialNumber: serial } });
	await expect(issue(admin, id, incoming())).rejects.toThrow();
	await issue(admin, id, out);
	await expect(
		issue(admin, id, { ...incoming(), returnedFromVendorAt: new Date(0).toISOString() })
	).rejects.toThrow();
	await expect(finish(admin, id, { ...repaired, cost: 0 })).rejects.toThrow();
	await updateRma(admin, id, { rmaNumber: 'R1' });
	await expect(finish(admin, id, { ...repaired, cost: 0 })).rejects.toMatchObject({ status: 422 });
	await issue(admin, id, incoming());
	await expect(finish(admin, id, repaired)).rejects.toMatchObject({ status: 400 });
	await expect(
		updateRma(admin, id, { serviceWarrantyExpiresAt: new Date(0).toISOString() })
	).rejects.toThrow();
	await updateRma(admin, id, {
		serviceWarrantyExpiresAt: new Date(Date.now() + 86400000).toISOString(),
		cost: 0
	});
	expect((await finish(admin, id, repaired)).ticket.cost).toBe(0);
	expect(await assetStatus(asset.id)).toBe('AVAILABLE');
});

it('mengizinkan afkir tanpa IN hanya dengan hasil eksplisit', async () => {
	const { id, asset } = await make();
	await updateRma(admin, id, { rmaNumber: 'R2', claimType: 'PAID', cost: 70000 });
	await issue(admin, id, out);
	await expect(
		finish(admin, id, { outcome: 'RETIRED', result: 'Sudah selesai' })
	).rejects.toThrow();
	await finish(admin, id, {
		outcome: 'RETIRED',
		result: 'Afkir karena rusak total dan barang tidak kembali'
	});
	expect(await assetStatus(asset.id)).toBe('RETIRED');
});

it('mengunci dua penerbit, mengenali retry, menolak konflik dan melindungi snapshot di PostgreSQL', async () => {
	const { id } = await make();
	const results = await Promise.allSettled([issue(admin, id, out), issue(other, id, out)]);
	expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
	const pass = (await issue(admin, id, out)).gatePass;
	expect(pass.documentNo).toMatch(/^SJ-\d{4}-\d{6}$/);
	expect(
		await prisma.auditLog.count({ where: { entityId: pass.id, action: 'GATE_PASS_ISSUED' } })
	).toBe(1);
	expect((await POST(event(id, admin, { ...out, carrierName: 'Lain' }))).status).toBe(409);
	for (const sql of [
		`UPDATE "GatePass" SET "snapshot"='{}'`,
		'DELETE FROM "GatePass"',
		'TRUNCATE "GatePass"'
	])
		await expect(prisma.$executeRawUnsafe(sql)).rejects.toThrow(/immutable/);
});

async function extract(id: string) {
	const res = await pdf(event(id));
	expect(res.status).toBe(200);
	expect(res.headers.get('content-type')).toBe('application/pdf');
	expect(res.headers.get('cache-control')).toBe('private, no-store');
	const raw = Buffer.from(await res.arrayBuffer()).toString('latin1');
	expect(raw).toContain('/MediaBox [0 0 595.28 841.89]');
	expect(raw.match(/\/Type \/Page\b/g)).toHaveLength(1);
	return Array.from(raw.matchAll(/<([0-9a-fA-F]+)>/g), (m) =>
		Buffer.from(m[1], 'hex').toString('latin1')
	).join('');
}

it('mencetak snapshot A4 privat, audit sebelum respons dan menjaga tautan helpdesk 2A', async () => {
	vi.stubEnv('COMPANY_NAME', 'Pabrik Jakarta');
	const { id, asset } = await make();
	const support = await prisma.supportTicket.create({
		data: {
			code: randomUUID(),
			category: { create: { name: randomUUID() } },
			title: 'Tiket',
			description: 'Masalah',
			firstRespondDueAt: new Date(),
			resolveDueAt: new Date(),
			maintenanceTicket: { connect: { id } }
		}
	});
	await prisma.assetSecret.create({
		data: {
			assetId: asset.id,
			kind: 'BIOS_UEFI_PASSWORD',
			ciphertext: Buffer.from('vault-private-12345'),
			iv: Buffer.alloc(12),
			authTag: Buffer.alloc(16),
			keyVersion: 1,
			updatedById: admin.id
		}
	});
	const receipt = await evidence();
	await updateRma(admin, id, {
		cost: 87654321,
		costDetails: 'BIAYA-PRIVAT',
		receiptEvidenceId: receipt.id,
		rmaNumber: 'RMA-123'
	});
	const first = (await issue(admin, id, out)).gatePass;
	const back = incoming();
	const second = (await issue(admin, id, back)).gatePass;
	expect((await issue(admin, id, back)).gatePass.id).toBe(second.id);
	expect(await assetStatus(asset.id)).toBe('IN_MAINTENANCE');
	for (const user of [staff, borrower])
		expect((await pdf(event(second.id, user))).status).toBe(403);
	expect(await extract(first.id)).toContain('BARANG KELUAR');
	const text = await extract(second.id);
	expect(
		await prisma.auditLog.count({ where: { entityId: second.id, action: 'GATE_PASS_DOWNLOADED' } })
	).toBe(1);
	for (const value of [
		'Pabrik Jakarta',
		first.documentNo,
		second.documentNo,
		'BARANG MASUK',
		'WIB',
		'RMA-123',
		id,
		'Vendor Asli',
		'Dewi',
		serial,
		name,
		'IT',
		'Pembawa / Kurir',
		'Security / Satpam'
	])
		expect(text).toContain(value);
	for (const value of [
		'87654321',
		'BIAYA-PRIVAT',
		receipt.id,
		receipt.imageKey,
		asset.qrToken,
		'KONTAK-PRIVAT',
		'vault',
		'qrToken',
		'ciphertext'
	])
		expect(text).not.toContain(value);
	vi.stubEnv('COMPANY_NAME', 'Kop baru');
	await prisma.vendor.update({ where: { id: vendorId }, data: { name: 'Vendor Baru' } });
	await prisma.asset.update({ where: { id: asset.id }, data: { name: 'Aset Baru' } });
	await finish(admin, id, repaired);
	expect(await extract(second.id)).toBe(text);
	expect(await prisma.supportTicket.findUnique({ where: { id: support.id } })).toMatchObject({
		maintenanceTicketId: id,
		status: 'NEW'
	});
});

it('membatalkan IN dan menahan PDF bila audit gagal', async () => {
	const { id } = await make();
	const { gatePass } = await issue(admin, id, out);
	await prisma.$executeRawUnsafe(
		`ALTER TABLE "AuditLog" ADD CONSTRAINT deny_audit CHECK (action NOT IN ('GATE_PASS_ISSUED','GATE_PASS_DOWNLOADED')) NOT VALID`
	);
	try {
		await expect(issue(admin, id, incoming())).rejects.toThrow();
		expect(await prisma.gatePass.count({ where: { ticketId: id } })).toBe(1);
		expect(
			(await prisma.maintenanceTicket.findUniqueOrThrow({ where: { id } })).returnedFromVendorAt
		).toBeNull();
		const res = await pdf(event(gatePass.id));
		expect(res.status).toBe(500);
		expect(res.headers.get('content-type')).not.toContain('application/pdf');
	} finally {
		await prisma.$executeRawUnsafe('ALTER TABLE "AuditLog" DROP CONSTRAINT deny_audit');
	}
});
it('menolak data RMA tidak sah langsung di PostgreSQL', async () => {
	const { id } = await make();
	for (const assignment of [
		'"cost"=-1',
		`"cost"='NaN'::numeric`,
		'"handler"=NULL',
		'"claimType"=NULL',
		`"returnedFromVendorAt"='1970-01-01'`,
		'"serviceWarrantyExpiresAt"=CURRENT_TIMESTAMP'
	]) {
		await expect(
			prisma.$executeRawUnsafe('UPDATE "MaintenanceTicket" SET ' + assignment + ' WHERE id=$1', id)
		).rejects.toMatchObject({ code: 'P2010', meta: { code: '23514' } });
	}
});
