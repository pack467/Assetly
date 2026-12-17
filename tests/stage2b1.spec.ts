import { describe, it, expect } from 'vitest';
import {
	mapAssetListResponseDto,
	mapAssetDetailResponseDto,
	mapAssetScanResponseDto,
	mapSyncBatchResponseDto,
	mapSyncListResponseDto,
	mapPublicOutageBannerDto
} from '../src/lib/server/dto';
import { sha256Hex } from '../src/lib/shared/sha256';
import { can } from '../src/lib/server/policy';

import { beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prisma } from '../src/lib/server/db';
import { lockTicket, lockMasters, lockEvidences } from '../src/lib/server/locks';
import {
	listMaster,
	saveMaster,
	readMaster,
	patchProfile,
	getProfile,
	specHistory,
	listWarranties,
	warrantyWindow
} from '../src/lib/server/services/cmdbService';
import {
	getAssetScanInfo,
	getAssetDetail,
	listAssets
} from '../src/lib/server/services/assetService';
import { getQuickReportContextByToken } from '../src/lib/server/services/quickReportService';
import { createUser, updateUser, listUsers } from '../src/lib/server/services/userService';
import { runWarrantyExpiryJob, isBackgroundSchedulerEnabled } from '../src/lib/server/jobs';
import {
	GET as profileGET,
	PATCH as profilePATCH
} from '../src/routes/api/v1/assets/[id]/profile/+server';

describe('2B-1 kontrak sebelum perluasan Asset', () => {
	for (const role of ['ADMIN', 'OFFICER', 'BORROWER'] as const) {
		it(role + ' mempertahankan scan, daftar, detail dan sync', () => {
			const actor = { id: 'me', role };
			const raw = {
				id: 'asset',
				code: 'AST',
				status: 'AVAILABLE',
				qrToken: 'token',
				homeLocation: { id: 'l', name: 'IT' },
				activeLoanItem: { borrowerId: 'other' },
				loanItems: []
			};
			const expected = {
				id: 'asset',
				code: 'AST',
				status: 'AVAILABLE',
				qrTokenHash: sha256Hex('token'),
				homeLocation: raw.homeLocation,
				activeLoanItem: role === 'BORROWER' ? null : raw.activeLoanItem,
				...(role === 'ADMIN' ? { qrToken: 'token', loanItems: [] } : {})
			};
			expect(mapAssetListResponseDto(actor, { items: [raw] })).toEqual({ items: [expected] });
			expect(mapAssetDetailResponseDto(actor, { asset: raw })).toEqual({ asset: expected });
			expect(
				mapAssetScanResponseDto(actor, {
					asset: raw,
					allowedActions: ['BORROW'],
					activeLoanItem: raw.activeLoanItem
				})
			).toEqual({
				asset: expected,
				allowedActions: ['BORROW'],
				activeLoanItem: expected.activeLoanItem
			});
			const result = { clientOpId: 'op', status: 'ACCEPTED', data: { loanId: 'loan' } };
			expect(mapSyncBatchResponseDto(actor, { results: [result] })).toEqual({ results: [result] });
			const op = { clientOpId: 'op', status: 'ACCEPTED', payload: { loanId: 'loan' } };
			expect(mapSyncListResponseDto(actor, { items: [op] })).toEqual({ items: [op] });
		});
	}
	it('publik hanya menerima banner aman', () => {
		expect(can(null, 'asset:read')).toBe(false);
		const banner = {
			id: 'b',
			title: 'T',
			message: 'M',
			serviceName: 'IT',
			vendorName: null,
			severity: 'MAJOR_OUTAGE',
			status: 'ACTIVE',
			startedAt: '2026-01-01',
			estimatedUpAt: null
		};
		expect(
			mapPublicOutageBannerDto({ ...banner, asset: { id: 'a' }, rootCauseNote: 'private' })
		).toEqual(banner);
	});
});

describe('2B-1 PostgreSQL dan kebijakan API', () => {
	const admin = { id: randomUUID(), role: 'ADMIN' as const },
		other = { id: randomUUID(), role: 'ADMIN' as const };
	const officer = { id: randomUUID(), role: 'OFFICER' as const },
		borrower = { id: randomUUID(), role: 'BORROWER' as const };
	const suffix = randomUUID().slice(0, 8);
	const categoryId = randomUUID();
	const newAsset = (expiry: Date | null = null) =>
		prisma.asset.create({
			data: {
				categoryId,
				name: 'Laptop',
				code: randomUUID(),
				qrToken: randomUUID(),
				warrantyExpiresAt: expiry
			}
		});
	beforeAll(async () => {
		await prisma.category.create({ data: { id: categoryId, name: '2B-' + suffix } });
		await prisma.user.createMany({
			data: [admin, other].map((u) => ({
				...u,
				name: 'Test 2B',
				passwordHash: 'invalid',
				email: u.id + '@test.invalid'
			}))
		});
	});
	afterAll(async () => {
		await prisma.asset.updateMany({
			where: { categoryId },
			data: { status: 'RETIRED', warrantyExpiresAt: null }
		});
		await prisma.user.updateMany({
			where: { id: { in: [admin.id, other.id] } },
			data: { isActive: false }
		});
	});
	it('tracker menghormati ticket → master ASC → evidence', async () => {
		await prisma.$transaction(async (tx) => {
			await lockTicket(tx, 'ticket');
			await lockMasters(tx, ['vendor:z', 'department:b', 'department:b']);
			await expect(lockMasters(tx, ['department:a'])).rejects.toThrow(/ASC/);
			await expect(lockTicket(tx, 'other')).rejects.toThrow(/namespace/);
			await lockEvidences(tx, ['proof']);
			await expect(lockMasters(tx, ['vendor:q'])).rejects.toThrow(/L3/);
		});
	});
	for (const kind of ['vendor', 'department'] as const) {
		it(kind + ' unik setelah trim dan case folding, termasuk SQL langsung', async () => {
			const data = { name: 'Operasi', code: 'IT-' + suffix };
			const item = (await saveMaster(admin, kind, data))[kind];
			expect((await readMaster(admin, kind, item.id))[kind].code).toBe(data.code.toUpperCase());
			const duplicate = { ...data, code: ' ' + data.code.toLowerCase() + ' ' };
			await expect(saveMaster(other, kind, duplicate)).rejects.toMatchObject({ status: 409 });
			await expect(
				kind === 'vendor'
					? prisma.vendor.create({ data: duplicate })
					: prisma.department.create({ data: duplicate })
			).rejects.toMatchObject({ code: 'P2002' });
			await expect(listMaster(officer, kind)).rejects.toMatchObject({ status: 403 });
			if (kind === 'department') {
				expect((await listMaster(officer, kind, { search: data.code }, true)).items).toEqual([
					{ id: item.id, name: data.name, code: item.code }
				]);
				const email = randomUUID() + '@test.invalid';
				const { user } = await createUser(admin, {
					name: 'User IT',
					role: 'BORROWER',
					isActive: true,
					password: 'Temporary-2B!',
					email,
					departmentId: item.id
				});
				expect((await listUsers(admin, { search: email })).items[0].departmentId).toBe(item.id);
				expect(
					(await updateUser(admin, user.id, { departmentId: null, isActive: false })).user
						.departmentId
				).toBeNull();
			}
		});
	}
	it('deaktivasi dan penautan mengikuti urutan serial, histori tetap ada', async () => {
		const d = (await saveMaster(admin, 'department', { code: 'race-' + suffix, name: 'Operasi' }))
			.department;
		const a = await newAsset();
		const [link, disable] = await Promise.allSettled([
			patchProfile(admin, a.id, { version: 0, departmentId: d.id }),
			saveMaster(other, 'department', { isActive: false }, undefined, d.id)
		]);
		expect(disable.status).toBe('fulfilled');
		if (link.status === 'rejected') expect(link.reason).toMatchObject({ status: 400 });
		expect((await getProfile(admin, a.id)).profile.departmentId).toBe(
			link.status === 'fulfilled' ? d.id : null
		);
		expect((await listMaster(officer, 'department', { search: d.code }, true)).items).toEqual([]);
		const b = await newAsset();
		await expect(
			patchProfile(admin, b.id, { version: 0, departmentId: d.id })
		).rejects.toMatchObject({ status: 400 });
	});
	it('validasi server dan CHECK SQL, konflik versi, diff teknis dan audit pembelian terpisah', async () => {
		const a = await newAsset();
		for (const bad of [
			{ macAddress: 'XX' },
			{ ramGb: 0 },
			{ storageGb: -1 },
			{ purchasePrice: -1 },
			{ warrantyStartsAt: '2027-01-01', warrantyExpiresAt: '2026-11-01' },
			{ warrantyStartsAt: '2026-02-30' },
			{ status: 'LOST' }
		]) {
			await expect(patchProfile(admin, a.id, { version: 0, ...bad })).rejects.toThrow();
		}
		await expect(
			prisma.asset.update({ where: { id: a.id }, data: { macAddress: 'invalid' } })
		).rejects.toThrow(/asset_mac_format/);
		const result = await Promise.allSettled(
			[admin, other].map((actor, i) =>
				patchProfile(actor, a.id, {
					version: 0,
					ramGb: i ? 8 : 16,
					macAddress: 'aa-bb-cc-dd-ee-ff',
					purchasePrice: 18000,
					poNumber: 'private'
				})
			)
		);
		expect(result.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
		expect(result.find((r) => r.status === 'rejected')?.reason).toMatchObject({ status: 409 });
		expect((await getProfile(admin, a.id)).profile.macAddress).toBe('AA:BB:CC:DD:EE:FF');
		const audit = await prisma.auditLog.findMany({ where: { entityId: a.id } });
		expect(audit).toHaveLength(2);
		expect(audit.find((r) => r.action === 'ASSET_PURCHASE_CHANGED')?.after).toEqual({
			version: 1,
			poNumber: 'private',
			purchasePrice: '18000'
		});
		expect((await specHistory(officer, a.id)).items[0]).toMatchObject({
			before: { version: 0, ramGb: null },
			after: { version: 1, macAddress: 'AA:BB:CC:DD:EE:FF' }
		});
	});
	it('API profil dan DTO bertingkat menutup CMDB untuk publik, peminjam dan cache', async () => {
		const a = await newAsset();
		const privateFields = { remoteId: 'private', poNumber: 'private', purchasePrice: 123456 };
		await patchProfile(admin, a.id, { version: 0, cpu: 'internal', ...privateFields });
		const event = (user: unknown) =>
			({
				url: new URL('http://localhost/'),
				locals: { user },
				params: { id: a.id },
				request: new Request('http://localhost/', { method: 'PATCH', body: '{}' })
			}) as never;
		for (const actor of [admin, officer, borrower, null]) {
			const response = await profileGET(event(actor));
			expect(response.status).toBe(actor === null ? 401 : actor === borrower ? 403 : 200);
			const body = await response.json();
			if (actor === admin)
				expect(body.profile).toMatchObject({
					cpu: 'internal',
					remoteId: 'private',
					poNumber: 'private',
					purchasePrice: '123456'
				});
			else expect(JSON.stringify(body)).not.toMatch(/private|purchasePrice|poNumber|remoteId/);
			if (actor === officer) expect(body.profile.cpu).toBe('internal');
			if (actor === admin) {
				const mobile = await profileGET({
					locals: { user: actor },
					params: { id: a.id },
					url: new URL('http://localhost/?view=technical')
				} as never);
				expect(mobile.headers.get('cache-control')).toContain('no-store');
				expect(await mobile.json()).toEqual({
					profile: expect.objectContaining({ cpu: 'internal' })
				});
				expect((await getProfile(admin, a.id, true)).profile).not.toHaveProperty('purchasePrice');
			}
			if (!actor) continue;
			if (actor !== admin) expect((await profilePATCH(event(actor))).status).toBe(403);
			for (const value of [
				mapAssetDetailResponseDto(actor, await getAssetDetail(actor, a.id)),
				mapAssetListResponseDto(actor, await listAssets(actor, { search: a.code })),
				mapAssetScanResponseDto(actor, await getAssetScanInfo(actor, { qrToken: a.qrToken })),
				mapAssetDetailResponseDto(actor, {
					asset: { ...a, futureColumn: 'private', category: { supplier: { phone: 'private' } } }
				}),
				mapSyncListResponseDto(actor, {
					items: [{ payload: { asset: { ...privateFields, cpu: 'internal' } } }]
				}),
				mapSyncBatchResponseDto(actor, { results: [{ data: { assets: [privateFields] } }] })
			])
				expect(JSON.stringify(value)).not.toMatch(
					/private|internal|purchasePrice|poNumber|remoteId|macAddress|warrantyExpiresAt/
				);
		}
		expect(JSON.stringify(await specHistory(officer, a.id))).not.toMatch(
			/private|actorId|purchasePrice/
		);
		expect(JSON.stringify(await getQuickReportContextByToken(a.qrToken))).not.toMatch(
			/private|internal|poNumber|remoteId|qrToken/
		);
		await expect(specHistory(borrower, a.id)).rejects.toMatchObject({ status: 403 });
		await expect(listWarranties(borrower)).rejects.toMatchObject({ status: 403 });
	});
	const now = new Date('2035-01-01T17:00:00.000Z');
	const day = 86400000;
	const config = {
		telegramDefaultChatId: 'team',
		telegramBotToken: 'fake-token',
		whatsappWebhookUrl: 'https://mock.invalid',
		supervisorContact: 'it'
	};
	it('H-31/30/29/0/+1 saat tengah malam WIB, null dan RETIRED', async () => {
		const assets = await Promise.all(
			[31, 30, 29, 0, -1].map((n) => newAsset(new Date(+now + n * day)))
		);
		const retired = await newAsset(now);
		await prisma.asset.update({ where: { id: retired.id }, data: { status: 'RETIRED' } });
		const assetIds = [...assets, retired, await newAsset()].map((a) => a.id);
		const fetchFn = vi.fn(async () => new Response('ok'));
		expect(warrantyWindow(new Date(+now - 1)).lt.getTime()).toBe(+now + 30 * day);
		const result = await runWarrantyExpiryJob({
			adminIds: [admin.id, other.id],
			now,
			assetIds,
			notifyOptions: { config, fetchFn }
		});
		expect(result.ok).toBe(true);
		expect(result.summary.evaluated).toBe(3);
		expect(fetchFn).toHaveBeenCalledTimes(6);
		for (const [i, id] of assetIds.entries()) {
			const rows = await prisma.notificationDelivery.findMany({
				where: {
					recipientUserId: admin.id,
					dedupeKey: { startsWith: 'WARRANTY_EXPIRY:' + id + ':' }
				}
			});
			expect(rows).toHaveLength([1, 2, 3].includes(i) ? 1 : 0);
		}
	}, 30000);
	it('job paralel, dedupe hari lokal dan perpanjangan', async () => {
		const asset = await newAsset(now);
		const fetchFn = vi.fn(async () => new Response('ok'));
		const run = () =>
			runWarrantyExpiryJob({
				adminIds: [admin.id, other.id],
				now,
				assetIds: [asset.id],
				notifyOptions: { config, fetchFn }
			});
		expect((await Promise.all([run(), run()])).every((r) => r.ok)).toBe(true);
		expect(fetchFn).toHaveBeenCalledTimes(2);
		await patchProfile(admin, asset.id, {
			version: 0,
			warrantyExpiresAt: new Date(+now + day - 1).toISOString()
		});
		expect((await run()).summary.queued).toBe(0);
		await patchProfile(admin, asset.id, {
			version: 1,
			warrantyExpiresAt: new Date(+now + day).toISOString()
		});
		await run();
		expect(fetchFn).toHaveBeenCalledTimes(4);
	}, 30000);
	it('retry maksimal tiga kali, kanal sukses tidak dikirim ulang', async () => {
		const asset = await newAsset(now);
		const fetchFn = vi.fn(
			async (url: RequestInfo | URL) =>
				new Response('', { status: String(url).includes('telegram') ? 503 : 200 })
		);
		const run = (mins: number) =>
			runWarrantyExpiryJob({
				adminIds: [admin.id, other.id],
				now: new Date(+now + mins * 60000),
				assetIds: [asset.id],
				notifyOptions: { config, fetchFn }
			});
		for (const minute of [0, 1, 15, 45, 120]) expect((await run(minute)).ok).toBe(true);
		expect(fetchFn).toHaveBeenCalledTimes(4);
		expect(
			await prisma.notificationDelivery.findFirst({
				where: {
					dedupeKey: { startsWith: 'WARRANTY_EXPIRY:' + asset.id + ':' },
					channel: 'TELEGRAM'
				}
			})
		).toMatchObject({
			attempts: 3,
			status: 'FAILED',
			nextAttemptAt: null,
			claimId: null,
			claimedUntil: null
		});
	}, 30000);
	it('lease aktif dipertahankan, lease usang dipulihkan, pengingat kedaluwarsa tidak dikirim', async () => {
		const asset = await newAsset(now);
		const base = {
			eventType: 'WARRANTY_EXPIRY',
			channel: 'TELEGRAM' as const,
			body: 'Test',
			destination: 'team',
			claimId: randomUUID(),
			claimedUntil: new Date(+now + 60000),
			attempts: 1
		};
		const key = 'WARRANTY_EXPIRY:' + asset.id + ':';
		const pending = await prisma.notificationDelivery.create({
			data: { ...base, dedupeKey: key + '2035-01-02:TELEGRAM:team' }
		});
		const stale = await prisma.notificationDelivery.create({
			data: { ...base, dedupeKey: key + '2035-01-01:TELEGRAM:team' }
		});
		const last = await prisma.notificationDelivery.create({
			data: { ...base, attempts: 3, dedupeKey: key + '2034-12-31:TELEGRAM:team' }
		});
		const fetchFn = vi.fn(async () => new Response('ok'));
		const { deliverWarrantyQueue } = await import('../src/lib/server/services/warrantyService');
		const run = (time: Date) =>
			deliverWarrantyQueue({ now: time, assetIds: [asset.id], notifyOptions: { config, fetchFn } });
		expect(await run(now)).toEqual({ sent: 0, failed: 0, skipped: 0 });
		expect(await run(new Date(+now + 61000))).toEqual({ sent: 1, failed: 1, skipped: 1 });
		expect(fetchFn).toHaveBeenCalledTimes(1);
		for (const [row, status] of [
			[pending, 'SENT'],
			[stale, 'SKIPPED'],
			[last, 'FAILED']
		] as const) {
			expect(await prisma.notificationDelivery.findUnique({ where: { id: row.id } })).toMatchObject(
				{ claimId: null, claimedUntil: null, status }
			);
		}
	});
	it('scheduler menghormati JOBS_ENABLED=false di luar mode test', () => {
		try {
			vi.stubEnv('NODE_ENV', 'production');
			vi.stubEnv('JOBS_ENABLED', 'false');
			expect(isBackgroundSchedulerEnabled()).toBe(false);
			vi.stubEnv('JOBS_ENABLED', 'true');
			expect(isBackgroundSchedulerEnabled()).toBe(true);
		} finally {
			vi.unstubAllEnvs();
		}
	});
});
