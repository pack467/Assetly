import { beforeAll, afterAll, beforeEach, afterEach, it, expect, vi, describe } from 'vitest';
import { execSync } from 'node:child_process';
import { randomUUID, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { TOTP, Secret } from 'otpauth';
import { prisma } from '../src/lib/server/db';
import { logger } from '../src/lib/server/logger';
import { lockAssetSecret, lockMasters, lockUsers, lockEvidences } from '../src/lib/server/locks';
import { can } from '../src/lib/server/policy';
import {
	mapAssetListResponseDto,
	mapAssetDetailResponseDto,
	mapAssetScanResponseDto,
	mapProfileDto,
	mapSyncBatchResponseDto,
	mapSyncListResponseDto
} from '../src/lib/server/dto';
import {
	listAssets,
	getAssetDetail,
	getAssetScanInfo
} from '../src/lib/server/services/assetService';
import { getProfile } from '../src/lib/server/services/cmdbService';
import { buildExportHttpResponse } from '../src/lib/server/services/reportService';
import { getQuickReportContextByToken } from '../src/lib/server/services/quickReportService';
import { AppError, toErrorResponse } from '../src/lib/shared/errors';
import { GET } from '../src/routes/api/v1/assets/[id]/secrets/+server';
import { PUT } from '../src/routes/api/v1/assets/[id]/secrets/[kind]/+server';
import { POST } from '../src/routes/api/v1/assets/[id]/secrets/[kind]/reveal/+server';
import { rotateVault } from '../scripts/vault-rotation.mjs';
import { keyring, unseal } from '../scripts/vault-crypto.mjs';
import { vaultVisibility } from '../src/lib/client/vaultVisibility';
import { kinds, type VaultKind } from '../src/lib/shared/vault';

const isolated = vi.hoisted(() => {
	const schema = 'vault_test_' + crypto.randomUUID().replaceAll('-', '');
	const url = new URL(process.env.DATABASE_URL!);
	url.searchParams.set('schema', schema);
	return { schema, url: url.toString() };
});
vi.mock('../src/lib/server/db', async () => {
	const { PrismaClient } = await import('@prisma/client');
	return { prisma: new PrismaClient({ datasourceUrl: isolated.url, log: [] }) };
});

const canary = '  Synthetic-Secret-2B2!  ';
const key = randomBytes(32).toString('base64');
const first = { ASSET_VAULT_MASTER_KEY: key, ASSET_VAULT_KEY_VERSION: '1' };
const bios = 'BIOS_UEFI_PASSWORD';
const reasonCode = 'MAINTENANCE';
const assetId = randomUUID(),
	otherId = randomUUID();
const otp = new TOTP({ secret: new Secret(), digits: 6, period: 30 });
let time = Date.now();
let actor = { id: '', isActive: true, role: 'ADMIN' as const },
	sessionId = '',
	ip = '';
const token = () => otp.generate({ timestamp: time });
const next = () => {
	time += 30000;
	return token();
};
const newAsset = async (id: string) =>
	prisma.asset.create({
		data: {
			id,
			code: randomUUID(),
			name: 'Test',
			qrToken: randomUUID(),
			category: { create: { name: randomUUID() } }
		}
	});
beforeAll(async () => {
	execSync(
		process.platform === 'win32' ? 'npx.cmd prisma migrate deploy' : 'npx prisma migrate deploy',
		{ env: { ...process.env, DATABASE_URL: isolated.url }, stdio: 'pipe' }
	);
	const [row] = await prisma.$queryRaw<{ name: string }[]>`SELECT current_schema() AS name`;
	expect(row.name).toBe(isolated.schema);
	await newAsset(assetId);
	await newAsset(otherId);
}, 60000);
afterAll(async () => {
	if (/^vault_test_[0-9a-f]{32}$/.test(isolated.schema))
		await prisma.$executeRawUnsafe('DROP SCHEMA IF EXISTS "' + isolated.schema + '" CASCADE');
	await prisma.$disconnect();
});
beforeEach(async () => {
	vi.stubEnv('ASSET_VAULT_MASTER_KEY', key);
	vi.stubEnv('ASSET_VAULT_KEY_VERSION', '1');
	vi.spyOn(logger, 'warn').mockImplementation(() => {});
	vi.spyOn(Date, 'now').mockImplementation(() => time);
	actor = { ...actor, id: randomUUID() };
	sessionId = randomUUID();
	ip = randomUUID();
	await prisma.user.create({
		data: {
			...actor,
			name: 'Admin',
			email: actor.id + '@test.invalid',
			passwordHash: 'invalid',
			mfaSecret: otp.secret.base32,
			sessions: {
				create: {
					id: sessionId,
					refreshTokenHash: randomUUID(),
					expiresAt: new Date(time + 86400000)
				}
			}
		}
	});
	await prisma.assetSecret.deleteMany();
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

function call(
	method: 'GET' | 'POST' | 'PUT',
	body?: unknown,
	kind: string = bios,
	id: string = assetId,
	user: unknown = actor,
	origin = 'https://itam.test',
	extra: Record<string, string> = {}
) {
	const url = new URL(origin + '/api/v1/assets/' + id + '/secrets');
	const event = {
		locals: { user, sessionId },
		params: { id, kind },
		getClientAddress: () => ip,
		url,
		request: new Request(url, {
			method,
			headers: { 'content-type': 'application/json', origin, ...extra },
			body: JSON.stringify(body)
		})
	};
	return { GET, POST, PUT }[method](event as never);
}
const proof = () => ({ reasonCode, totpCode: next() });
const put = (
	secretValue: unknown = canary,
	expectedRevision = 0,
	kind: VaultKind = bios,
	id = assetId
) => call('PUT', { ...proof(), secretValue, expectedRevision }, kind, id);
const reveal = (kind: VaultKind = bios, id = assetId) => call('POST', proof(), kind, id);
const stored = (kind: VaultKind = bios, id = assetId) =>
	prisma.assetSecret.findUniqueOrThrow({ where: { assetId_kind: { assetId: id, kind } } });
const secretPattern =
	/Synthetic-Secret-2B2|secretValue|assetSecrets|ciphertext|authTag|keyVersion|vaultMetadata|hasSecrets|secretKinds|"iv"|"secrets"|"revision"/;

describe('2B-2 integritas dan batas akses', () => {
	it('tracker L2, master(33), asset_secret(36), L4', async () => {
		await prisma.$transaction(async (tx) => {
			await lockUsers(tx, [actor.id]);
			await lockMasters(tx, ['vendor:1']);
			await lockAssetSecret(tx, 'b');
			await expect(lockAssetSecret(tx, 'a')).rejects.toThrow(/ASC/);
			await expect(lockMasters(tx, ['vendor:2'])).rejects.toThrow(/namespace/);
			await expect(lockUsers(tx, [otherId])).rejects.toThrow(/L2/);
			await lockEvidences(tx, ['e']);
			await expect(lockAssetSecret(tx, 'c')).rejects.toThrow(/L3/);
		});
	});
	for (const kind of kinds) {
		it(kind + ' tulis, buka dan ganti tanpa echo atau perubahan spasi', async () => {
			const value =
				kind === bios
					? canary
					: kind === 'LOCAL_ADMIN'
						? { username: 'canary-login', password: canary }
						: '000001-000002-000003-000004-000005-000006-000007-000008';
			const normalized =
				typeof value === 'string' && kind !== bios ? value.replaceAll('-', '') : value;
			const created = await put(value, 0, kind);
			expect(created.status).toBe(200);
			expect(await created.json()).toEqual({ kind, revision: 1, updatedAt: expect.any(String) });
			const row = await stored(kind);
			expect(row.iv.byteLength).toBe(12);
			expect(row.authTag.byteLength).toBe(16);
			expect(Buffer.from(row.ciphertext).toString()).not.toContain(
				typeof normalized === 'string' ? normalized : normalized.username
			);
			const res = await reveal(kind);
			expect(res.headers.get('cache-control')).toBe('private, no-store');
			expect(await res.json()).toEqual({ secretValue: normalized });
			expect((await put(value, 0, kind)).status).toBe(409);
			const replacement =
				kind === bios
					? ' changed '
					: kind === 'LOCAL_ADMIN'
						? { username: 'new', password: ' password ' }
						: '0'.repeat(48);
			expect((await put(replacement, 1, kind)).status).toBe(200);
			const changed = await stored(kind);
			expect(changed.iv).not.toEqual(row.iv);
			expect(changed.revision).toBe(2);
			expect(await (await reveal(kind)).json()).toEqual({ secretValue: replacement });
			expect(await (await call('GET')).json()).toEqual({
				items: [{ kind, revision: 2, updatedAt: expect.any(String) }]
			});
			const logs = await prisma.auditLog.findMany({ where: { entityId: row.id } });
			expect(logs).toHaveLength(4);
			expect(logs).toContainEqual(
				expect.objectContaining({
					actorId: actor.id,
					action: 'ASSET_SECRET_REVEALED',
					entityType: 'AssetSecret',
					after: { assetId, kind, reasonCode, revision: 2 }
				})
			);
			expect(JSON.stringify(logs)).not.toMatch(
				/canary-login|Synthetic-Secret|secretValue|password|totpCode|ciphertext/
			);
		});
	}
	it('menolak alasan bebas, kode rusak dan bentuk nilai lain', async () => {
		expect(
			(
				await call('PUT', {
					...proof(),
					reasonCode: canary,
					expectedRevision: 0,
					secretValue: canary
				})
			).status
		).toBe(400);
		expect((await call('POST', { reasonCode, totpCode: '12345' })).status).toBe(400);
		expect((await put('1'.repeat(47), 0, kinds[0])).status).toBe(400);
		expect((await put({ username: 'u' }, 0, 'LOCAL_ADMIN')).status).toBe(400);
		expect((await put('')).status).toBe(400);
		expect(await prisma.assetSecret.count()).toBe(0);
	});
	it('kunci kosong, salah panjang atau Base64 nonkanonis gagal tertutup', async () => {
		await put();
		for (const bad of [
			'',
			key + ' ',
			key.slice(1),
			randomBytes(31).toString('base64'),
			'!'.repeat(44)
		]) {
			vi.stubEnv('ASSET_VAULT_MASTER_KEY', bad);
			const r = await call('GET');
			expect(r.status).toBe(503);
			expect(await r.text()).not.toMatch(secretPattern);
		}
		vi.stubEnv('ASSET_VAULT_MASTER_KEY', randomBytes(32).toString('base64'));
		expect((await reveal()).status).toBe(503);
		expect((await put('ganti', 1)).status).toBe(503);
		expect((await stored()).revision).toBe(1);
	});
	it('setiap bagian AAD, ciphertext, tag dan IV diautentikasi', async () => {
		await put();
		const row = await stored();
		const ring = keyring({
			...first,
			ASSET_VAULT_KEY_VERSION: '2',
			ASSET_VAULT_KEY_V1: key,
			ASSET_VAULT_MASTER_KEY: randomBytes(32).toString('base64')
		});
		for (const change of [
			{ kind: 'LOCAL_ADMIN' },
			{ revision: 2 },
			{ assetId: otherId },
			{ keyVersion: 2 },
			{ ciphertext: randomBytes(12) },
			{ iv: randomBytes(12) },
			{ authTag: randomBytes(16) }
		]) {
			expect(() => unseal(ring, { ...row, ...change })).toThrow();
		}
		await prisma.assetSecret.update({ where: { id: row.id }, data: { assetId: otherId } });
		expect((await reveal(bios, otherId)).status).toBe(503);
		expect((await put('x', 1, bios, otherId)).status).toBe(503);
		for (const data of [
			{ authTag: randomBytes(15) },
			{ iv: randomBytes(13) },
			{ ciphertext: Buffer.alloc(0) },
			{ keyVersion: 0 },
			{ revision: 0 }
		]) {
			await expect(prisma.assetSecret.update({ where: { id: row.id }, data })).rejects.toThrow();
		}
	});
	it('satu langkah TOTP hanya berhasil satu kali termasuk permintaan paralel', async () => {
		await put();
		expect((await call('POST', { reasonCode, totpCode: token() })).status).toBe(401);
		const p = proof();
		const responses = await Promise.all([call('POST', p), call('POST', p)]);
		expect(responses.map((r) => r.status).sort()).toEqual([200, 401]);
		expect(
			await prisma.auditLog.count({ where: { actorId: actor.id, action: 'ASSET_SECRET_REVEALED' } })
		).toBe(1);
	});
	it('publik, petugas, peminjam, bearer, aset dan jenis salah, sesi dicabut dan admin nonaktif', async () => {
		for (const user of [null, { ...actor, role: 'OFFICER' }, { ...actor, role: 'BORROWER' }]) {
			for (const action of [
				'asset_secret:metadata',
				'asset_secret:write',
				'asset_secret:reveal'
			] as const)
				expect(can(user as typeof actor, action)).toBe(false);
			for (const method of ['GET', 'PUT', 'POST'] as const) {
				const r = await call(method, method === 'GET' ? undefined : proof(), bios, assetId, user);
				expect(r.status).toBe(user ? 403 : 401);
				expect(r.headers.get('cache-control')).toBe('private, no-store');
			}
		}
		expect(
			(
				await call('GET', undefined, bios, assetId, actor, 'https://itam.test', {
					authorization: 'Bearer example'
				})
			).status
		).toBe(403);
		expect((await call('GET', undefined, bios, 'invalid')).status).toBe(400);
		expect((await call('GET', undefined, bios, randomUUID())).status).toBe(404);
		expect((await call('POST', proof(), 'INVALID')).status).toBe(400);
		await prisma.session.update({ where: { id: sessionId }, data: { revokedAt: new Date() } });
		expect((await reveal()).status).toBe(401);
		await prisma.user.update({ where: { id: actor.id }, data: { isActive: false } });
		expect((await put()).status).toBe(401);
	});
	it('HTTPS produksi dan pengecualian localhost', async () => {
		vi.stubEnv('NODE_ENV', 'production');
		expect((await call('POST', proof(), bios, assetId, actor, 'http://example.test')).status).toBe(
			403
		);
		expect((await call('GET', undefined, bios, assetId, actor, 'http://localhost')).status).toBe(
			200
		);
	});
	it('batas IP mencakup akun berbeda dan kedaluwarsa setelah 15 menit', async () => {
		const base = actor;
		for (let i = 0; i < 20; i++) {
			actor = { ...base, id: randomUUID() };
			expect((await call('POST', proof())).status).toBe(401);
		}
		actor = base;
		expect((await put()).status).toBe(429);
		time += 901000;
		expect((await put()).status).toBe(200);
	});
	it('429 tetap berlaku ketika IP berganti', async () => {
		for (let i = 0; i < 5; i++) {
			ip = randomUUID();
			expect((await call('POST', { reasonCode, totpCode: 'x' })).status).toBe(400);
		}
		const r = await reveal();
		expect(r.status).toBe(429);
		expect(r.headers.has('retry-after')).toBe(true);
	});

	for (const deferred of [false, true]) {
		it(
			'tidak mengirim nilai bila ' + (deferred ? 'COMMIT' : 'INSERT AuditLog') + ' gagal',
			async () => {
				expect((await put()).status).toBe(200);
				const step = (await prisma.user.findUniqueOrThrow({ where: { id: actor.id } }))
					.lastTotpStep;
				await prisma.$executeRawUnsafe(
					`CREATE OR REPLACE FUNCTION reject_reveal() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic rollback'; END $$`
				);
				await prisma.$executeRawUnsafe(
					`CREATE ${deferred ? 'CONSTRAINT' : ''} TRIGGER block_reveal ${deferred ? 'AFTER' : 'BEFORE'} INSERT ON "AuditLog" ${deferred ? 'DEFERRABLE INITIALLY DEFERRED' : ''} FOR EACH ROW WHEN (NEW.action='ASSET_SECRET_REVEALED') EXECUTE FUNCTION reject_reveal()`
				);
				try {
					const r = await reveal();
					expect(r.status).toBe(503);
					expect(await r.text()).not.toMatch(secretPattern);
					expect(
						await prisma.auditLog.count({
							where: { actorId: actor.id, action: 'ASSET_SECRET_REVEALED' }
						})
					).toBe(0);
					expect(
						(await prisma.user.findUniqueOrThrow({ where: { id: actor.id } })).lastTotpStep
					).toBe(step);
				} finally {
					await prisma.$executeRawUnsafe('DROP TRIGGER block_reveal ON "AuditLog"');
				}
			}
		);
	}
	it('canary tidak muncul pada DB, DTO termasuk ADMIN, sync, laporan, ekspor, galat dan log', async () => {
		await put();
		const row = await stored();
		const raw = {
			assetSecrets: [row],
			secrets: [row],
			vaultMetadata: { revision: 1 },
			iv: canary,
			authTag: canary,
			secretValue: canary,
			keyVersion: 1,
			ciphertext: canary,
			hasSecrets: true
		};
		const nested = { items: [{ payload: { nested: [raw] } }] };
		const marker = (value: unknown) => {
			const serialized = JSON.stringify(value);
			expect(serialized).not.toMatch(secretPattern);
			expect(serialized).not.toContain(key);
			expect(serialized).not.toContain(Buffer.from(row.ciphertext).toString('base64'));
		};
		for (const role of ['ADMIN', 'OFFICER', 'BORROWER'] as const) {
			const user = { ...actor, role };
			marker(mapAssetDetailResponseDto(user, await getAssetDetail(user, assetId)));
			marker(mapAssetListResponseDto(user, await listAssets(user)));
			marker(
				mapAssetScanResponseDto(
					user,
					await getAssetScanInfo(user, {
						code: (await prisma.asset.findUniqueOrThrow({ where: { id: assetId } })).code
					})
				)
			);
			marker(
				mapAssetDetailResponseDto(user, { asset: { ...raw, category: raw, accessories: [raw] } })
			);
			marker(mapSyncListResponseDto(user, nested));
			marker(mapSyncBatchResponseDto(user, { results: [{ data: nested }] }));
			if (role !== 'BORROWER') {
				marker(await getProfile(user, assetId));
				marker(mapProfileDto(user, { ...raw, cpu: raw }));
			}
		}
		marker(
			await getQuickReportContextByToken(
				(await prisma.asset.findUniqueOrThrow({ where: { id: assetId } })).qrToken
			)
		);
		for (const format of ['json', 'csv'] as const) {
			const exportResponse = await buildExportHttpResponse(actor, 'assets', {
				format,
				page: 1,
				pageSize: 20
			});
			marker(await exportResponse.text());
		}
		marker(await toErrorResponse(new AppError('VALIDATION_ERROR', 'Input salah', nested)).json());
		marker(await (await call('POST', { ...proof(), extra: canary })).text());
		expect(vi.mocked(logger.warn)).toHaveBeenCalled();
		marker(vi.mocked(logger.warn).mock.calls);
		expect(Buffer.from(row.ciphertext).includes(Buffer.from(canary))).toBe(false);
		const audit = await prisma.auditLog.findMany({ where: { entityId: row.id } });
		expect(JSON.stringify(audit)).not.toContain(key);
		expect(JSON.stringify(audit)).not.toContain(canary);
	});
	it('rotasi parsial dapat dilanjutkan dan semua baris diverifikasi dengan kunci baru saja', async () => {
		await put();
		await put(canary, 0, bios, otherId);
		const old = await prisma.assetSecret.findMany();
		const newKey = randomBytes(32).toString('base64');
		const current = { ASSET_VAULT_MASTER_KEY: newKey, ASSET_VAULT_KEY_VERSION: '2' };
		const ring = { ...current, ASSET_VAULT_KEY_V1: key };
		expect(await rotateVault(prisma, ring, { size: 1, maxBatches: 1 })).toEqual({
			complete: false,
			total: 2,
			rotated: 1
		});
		await expect(rotateVault(prisma, current, { verifyOnly: true })).rejects.toThrow();
		expect(await rotateVault(prisma, ring, { size: 1 })).toEqual({
			complete: true,
			total: 2,
			rotated: 1
		});
		expect((await rotateVault(prisma, current, { verifyOnly: true })).total).toBe(2);
		for (const row of await prisma.assetSecret.findMany()) {
			expect(row.keyVersion).toBe(2);
			expect(row.iv).not.toEqual(old.find((r) => r.id === row.id)?.iv);
			expect(JSON.parse(unseal(keyring(current), row).toString())).toBe(canary);
			expect(() => unseal(keyring(first), row)).toThrow();
		}
		vi.stubEnv('ASSET_VAULT_MASTER_KEY', newKey);
		vi.stubEnv('ASSET_VAULT_KEY_VERSION', '2');
		expect(await (await reveal()).json()).toEqual({ secretValue: canary });
	});
	it('UI menghapus nilai pada 30 detik, blur, tab tersembunyi, navigasi dan respons terlambat', () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		let shown = '';
		const win = new EventTarget(),
			doc = new EventTarget();
		const guard = vaultVisibility(() => (shown = ''));
		const detach = guard.listen(win, doc);
		const show = () => guard.show(guard.begin(), () => (shown = canary));
		show();
		vi.advanceTimersByTime(29999);
		expect(shown).toBe(canary);
		vi.advanceTimersByTime(1);
		expect(shown).toBe('');
		for (const event of ['blur', 'pagehide', 'visibilitychange']) {
			show();
			const target = event === 'visibilitychange' ? doc : win;
			target.dispatchEvent(new Event(event));
			expect(shown).toBe('');
			const ticket = guard.begin();
			target.dispatchEvent(new Event(event));
			guard.show(ticket, () => (shown = canary));
			expect(shown).toBe('');
		}
		show();
		detach();
		expect(shown).toBe('');
		const ui = readFileSync('src/routes/admin/assets/[id]/vault/+page.svelte', 'utf8');
		expect(ui).toContain('beforeNavigate');
		expect(ui).not.toMatch(
			/localStorage|sessionStorage|clipboard|console\.|ASSET_VAULT_MASTER_KEY/
		);
	});
});
