import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { handle } from '../src/hooks.server';
import { prisma } from '../src/lib/server/db';
import { hashPassword } from '../src/lib/server/auth/password';
import { signAccessToken } from '../src/lib/server/auth/tokens';
import type { PolicyUser } from '../src/lib/server/policy';
import { processSyncBatch } from '../src/lib/server/services/syncService';
import { uploadEvidence } from '../src/lib/server/services/evidenceService';
import { createCategory } from '../src/lib/server/services/categoryService';
import { createLocation } from '../src/lib/server/services/locationService';
import { createUser } from '../src/lib/server/services/userService';
import { createAsset } from '../src/lib/server/services/assetService';
import {
	createLoan,
	getLoanDetail,
	listLoans,
	returnLoanItem
} from '../src/lib/server/services/loanService';
import { createHandover } from '../src/lib/server/services/handoverService';
import { listAuditLogs } from '../src/lib/server/services/auditService';
import { loginUser } from '../src/lib/server/auth/service';
import * as passwordModule from '../src/lib/server/auth/password';
import { parseAllowedCorsOrigins } from '../src/lib/server/cors';
import { POST as postEvidenceHandler } from '../src/routes/api/v1/evidence/+server';
import { GET as getHandoversHandler } from '../src/routes/api/v1/handovers/+server';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { vi } from 'vitest';
import { createMobileApiClient } from '../src/lib/client/api';
import { createMemoryTokenStorage } from '../src/lib/client/tokenStorage';
import { createMemoryOfflineQueueStorage } from '../src/lib/client/offlineQueue';
import { enqueueOfflineOperation, syncPendingOperations } from '../src/lib/client/syncManager';

describe('Audit Sisa Temuan SEDANG (S-02, S-06, S-07, S-09, S-10) & RENDAH (R-01 s.d. R-15)', () => {
	let officerActor: PolicyUser;
	let officerToken = '';

	beforeAll(async () => {
		await prisma.$connect();
		const suffix = randomUUID().slice(0, 8);
		const pwdHash = await hashPassword('AuditMedLow!2026');
		const officer = await prisma.user.create({
			data: {
				name: `Officer MedLow ${suffix}`,
				email: `officer-ml-${suffix}@itam.local`,
				passwordHash: pwdHash,
				role: 'OFFICER',
				isActive: true
			}
		});
		officerActor = { id: officer.id, role: 'OFFICER', isActive: true };
		officerToken = await signAccessToken({
			sub: officer.id,
			sid: randomUUID(),
			role: 'OFFICER',
			email: officer.email,
			name: officer.name
		});
	});

	afterAll(async () => {
		await prisma.$disconnect();
	});

	describe('[S-02] Isolasi PrismaClientKnownRequestError non-transient (P2003 / P2025) di /api/v1/sync', () => {
		it('memetakan P2003 dan P2025 menjadi item REJECTED tanpa menggagalkan operasi lain dalam batch yang sama, sementara P2028/P2034 tetap dilempar sebagai error transient', async () => {
			const opPoisonP2003 = randomUUID();
			const opPoisonP2025 = randomUUID();
			const opHealthyOpen = randomUUID();

			// Tutup shift terbuka bila ada agar SHIFT_OPEN sehat dapat diterima
			await prisma.shift.updateMany({
				where: { userId: officerActor.id, status: 'OPEN' },
				data: { status: 'CLOSED', closedAt: new Date() }
			});

			let mainTxCallIndex = 0;
			const proxiedDb = new Proxy(prisma, {
				get(target, prop, receiver) {
					if (prop === '$transaction') {
						return async (fn: unknown, opts?: unknown) => {
							mainTxCallIndex += 1;
							// Panggilan #1 = transaksi utama opPoisonP2003 -> lempar P2003
							if (mainTxCallIndex === 1) {
								throw new Prisma.PrismaClientKnownRequestError(
									'Foreign key constraint failed on the field: `foreign_id`',
									{ code: 'P2003', clientVersion: '6.19.3' }
								);
							}
							// Panggilan #2 = recordFailedSyncOperationSeparately untuk opPoisonP2003 -> biarkan jalan asli
							// Panggilan #3 = transaksi utama opPoisonP2025 -> lempar P2025
							if (mainTxCallIndex === 3) {
								throw new Prisma.PrismaClientKnownRequestError('Record to update not found.', {
									code: 'P2025',
									clientVersion: '6.19.3'
								});
							}
							return (target.$transaction as (...args: unknown[]) => unknown)(fn, opts);
						};
					}
					return Reflect.get(target, prop, receiver);
				}
			});

			const nowIso = new Date().toISOString();
			const batchRes = await processSyncBatch(
				officerActor,
				{
					operations: [
						{
							clientOpId: opPoisonP2003,
							type: 'SHIFT_OPEN',
							clientCreatedAt: nowIso,
							payload: { note: 'Simulasi P2003' }
						},
						{
							clientOpId: opPoisonP2025,
							type: 'SHIFT_OPEN',
							clientCreatedAt: nowIso,
							payload: { note: 'Simulasi P2025' }
						},
						{
							clientOpId: opHealthyOpen,
							type: 'SHIFT_OPEN',
							clientCreatedAt: nowIso,
							payload: { note: 'Shift sehat setelah poison pill' }
						}
					]
				},
				'127.0.0.1',
				proxiedDb
			);

			expect(batchRes.results).toHaveLength(3);
			expect(batchRes.results[0].clientOpId).toBe(opPoisonP2003);
			expect(batchRes.results[0].status).toBe('REJECTED');
			expect(batchRes.results[1].clientOpId).toBe(opPoisonP2025);
			expect(batchRes.results[1].status).toBe('REJECTED');
			expect(batchRes.results[2].clientOpId).toBe(opHealthyOpen);
			expect(batchRes.results[2].status).toBe('ACCEPTED');

			// Bersihkan shift uji
			await prisma.shift.updateMany({
				where: { userId: officerActor.id, status: 'OPEN' },
				data: { status: 'CLOSED', closedAt: new Date() }
			});

			// Pastikan P2028 (transient lock/pool timeout) TETAP dilempar (tidak ditelan jadi REJECTED!)
			const transientDb = new Proxy(prisma, {
				get(target, prop, receiver) {
					if (prop === '$transaction') {
						return async () => {
							throw new Prisma.PrismaClientKnownRequestError(
								'Transaction API error: Unable to start a transaction in the given time.',
								{ code: 'P2028', clientVersion: '6.19.3' }
							);
						};
					}
					return Reflect.get(target, prop, receiver);
				}
			});

			await expect(
				processSyncBatch(
					officerActor,
					{
						operations: [
							{
								clientOpId: randomUUID(),
								type: 'SHIFT_OPEN',
								clientCreatedAt: nowIso,
								payload: {}
							}
						]
					},
					'127.0.0.1',
					transientDb
				)
			).rejects.toMatchObject({ code: 'P2028' });
		});
	});

	describe('[S-06] Paksa-Update MIN_APP_VERSION (Header X-App-Version, Blokir APK Tanpa Header, & Tahan Antrean 426)', () => {
		it('mengirim header X-App-Version dari mobileApi, menolak request mobile Bearer tanpa header saat MIN_APP_VERSION aktif (426), mengizinkan web admin cookie tanpa header, dan menahan operasi offline tetap PENDING saat menerima 426', async () => {
			// 1. mobileApi wajib menyertakan header x-app-version pada request biasa, login, dan refresh
			const seenHeaders: Array<{ url: string; version: string | null }> = [];
			const tokenStorage = createMemoryTokenStorage({
				accessToken: officerToken,
				refreshToken: 'refresh-token-s06'
			});

			const inspectApi = createMobileApiClient({
				baseUrl: 'https://itam.internal',
				storage: tokenStorage,
				fetchFn: async (input, init) => {
					const h = new Headers(init?.headers ?? {});
					seenHeaders.push({
						url: String(input),
						version: h.get('x-app-version')
					});
					return new Response(JSON.stringify({ ok: true }), {
						status: 200,
						headers: { 'content-type': 'application/json' }
					});
				}
			});

			await inspectApi.get('/api/v1/assets');
			await inspectApi.login({ email: 'u@itam.local', password: 'secret' });
			expect(seenHeaders).toHaveLength(2);
			expect(seenHeaders[0].version).toMatch(/^\d+\.\d+\.\d+/);
			expect(seenHeaders[1].version).toMatch(/^\d+\.\d+\.\d+/);

			// 2. hooks.server.ts: saat MIN_APP_VERSION=0.2.0 diatur:
			//    - Request mobile (Bearer / origin Capacitor) TANPA X-App-Version wajib ditolak 426 APP_UPDATE_REQUIRED
			//    - Request mobile dengan X-App-Version: 0.1.0 wajib ditolak 426 APP_UPDATE_REQUIRED
			//    - Request Web Admin (same-origin cookie tanpa Bearer) dan /api/v1/health tetap diizinkan (200)
			const prevMinVer = process.env.MIN_APP_VERSION;
			process.env.MIN_APP_VERSION = '0.2.0';
			try {
				const invokeHook = async (req: Request) =>
					handle({
						event: {
							request: req,
							url: new URL(req.url),
							locals: {} as App.Locals,
							cookies: {
								get: () => undefined,
								set: () => {},
								delete: () => {},
								getAll: () => [],
								serialize: () => ''
							},
							getClientAddress: () => '127.0.0.1'
						} as never,
						resolve: async () => new Response(JSON.stringify({ passed: true }), { status: 200 })
					});

				// APK lama dengan Bearer tetapi tanpa header X-App-Version -> harus 426!
				const resBearerNoHeader = await invokeHook(
					new Request('https://itam.internal/api/v1/assets', {
						method: 'GET',
						headers: { authorization: `Bearer ${officerToken}` }
					})
				);
				expect(resBearerNoHeader.status).toBe(426);
				expect((await resBearerNoHeader.json()).error.code).toBe('APP_UPDATE_REQUIRED');

				// APK lama dengan X-App-Version 0.1.0 (< 0.2.0) -> 426
				const resBearerOldVer = await invokeHook(
					new Request('https://itam.internal/api/v1/assets', {
						method: 'GET',
						headers: {
							authorization: `Bearer ${officerToken}`,
							'x-app-version': '0.1.0'
						}
					})
				);
				expect(resBearerOldVer.status).toBe(426);

				// APK baru dengan X-App-Version 0.2.0 -> lolos (200)
				const resBearerNewVer = await invokeHook(
					new Request('https://itam.internal/api/v1/assets', {
						method: 'GET',
						headers: {
							authorization: `Bearer ${officerToken}`,
							'x-app-version': '0.2.0'
						}
					})
				);
				expect(resBearerNewVer.status).toBe(200);

				// Web Admin (same-origin tanpa Bearer & tanpa X-App-Version) -> lolos (200)
				const resWebAdmin = await invokeHook(
					new Request('https://itam.internal/api/v1/assets', {
						method: 'GET',
						headers: { origin: 'https://itam.internal' }
					})
				);
				expect(resWebAdmin.status).toBe(200);

				// Health check publik -> lolos (200)
				const resHealth = await invokeHook(
					new Request('https://itam.internal/api/v1/health', { method: 'GET' })
				);
				expect(resHealth.status).toBe(200);
			} finally {
				if (prevMinVer === undefined) {
					delete process.env.MIN_APP_VERSION;
				} else {
					process.env.MIN_APP_VERSION = prevMinVer;
				}
			}

			// 3. syncManager: saat server membalas 426 APP_UPDATE_REQUIRED (baik di /evidence maupun /sync),
			//    operasi antrean WAJIB ditahan tetap PENDING dengan errorCode = 'APP_UPDATE_REQUIRED'
			//    (TIDAK dihapus/REJECTED dan TIDAK menaikkan retryCount menjadi "Operasi Macet")
			const queueStorage = createMemoryOfflineQueueStorage();
			const api426 = createMobileApiClient({
				baseUrl: 'https://itam.internal',
				storage: tokenStorage,
				fetchFn: async () =>
					new Response(
						JSON.stringify({
							error: {
								code: 'APP_UPDATE_REQUIRED',
								message: 'Harap perbarui ke minimal versi 0.2.0.',
								details: { minAppVersion: '0.2.0', currentVersion: '0.1.0' }
							}
						}),
						{ status: 426, headers: { 'content-type': 'application/json' } }
					)
			});

			const queued = await enqueueOfflineOperation(
				{
					userId: officerActor.id,
					type: 'LOAN_CREATE',
					label: 'Pinjam AST-S06',
					payload: {
						purpose: 'Uji 426',
						expectedReturnAt: new Date(Date.now() + 86400_000).toISOString(),
						items: [{ assetId: '00000000-0000-4000-8000-000000000099' }]
					},
					pendingEvidence: {
						purpose: 'CHECKOUT',
						captureSource: 'CAMERA',
						takenAtDevice: new Date().toISOString(),
						gpsAvailable: false,
						latitude: null,
						longitude: null,
						accuracyM: null,
						isMockLocation: false,
						locationId: '00000000-0000-4000-8000-000000000088',
						imageBase64: Buffer.from('fake-jpeg').toString('base64'),
						mimeType: 'image/jpeg'
					}
				},
				queueStorage
			);

			const outcome = await syncPendingOperations({
				apiClient: api426,
				storage: queueStorage,
				userId: officerActor.id,
				force: true
			});

			expect(outcome.rejected).toBe(0);
			expect(outcome.stillPending).toBe(1);
			const heldItem = await queueStorage.getById(queued.clientOpId);
			expect(heldItem?.syncState).toBe('PENDING');
			expect(heldItem?.errorCode).toBe('APP_UPDATE_REQUIRED');
			expect(heldItem?.retryCount).toBe(0);
			// Foto base64 masih utuh tersimpan di antrean sampai aplikasi diperbarui
			expect(heldItem?.pendingEvidence?.imageBase64.length).toBeGreaterThan(0);
		});
	});

	describe('[S-07] Risiko Foto Offline: Cegah False Positive CLOCK_SKEW / CLOCK_SKEW_LARGE saat Foto Offline Tersinkron Setelah Foto Online Baru', () => {
		const VALID_JPEG = Buffer.from([
			0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00,
			0x48, 0x00, 0x48, 0x00, 0x00, 0xff, 0xd9
		]);

		it('menilai foto offline A (diambil 90 menit lalu) yang terunggah SETELAH foto online B sebagai NORMAL + OFFLINE_CAPTURE tanpa false positive CLOCK_SKEW_LARGE', async () => {
			const suffix = randomUUID().slice(0, 8);
			const pwdHash = await hashPassword('AuditS07!2026');
			const adminDb = await prisma.user.create({
				data: {
					name: `Admin S07 ${suffix}`,
					email: `admin-s07-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'ADMIN',
					isActive: true
				}
			});
			const adminActor: PolicyUser = { id: adminDb.id, role: 'ADMIN', isActive: true };

			const loc = await prisma.location.create({
				data: {
					name: `Lokasi S07 ${suffix}`,
					latitude: -6.2001,
					longitude: 106.8167,
					radiusM: 150,
					isActive: true
				}
			});

			// 0. Bukti awal P0 3 jam lalu (diterima server 3 jam lalu) untuk memastikan batas kausalitas lama tetap terjaga
			const threeHoursAgo = new Date(Date.now() - 3 * 3600 * 1000);
			await prisma.evidence.create({
				data: {
					purpose: 'CHECKOUT',
					imageKey: `evidence/s07-p0-${suffix}.jpg`,
					userId: adminActor.id,
					takenAtDevice: threeHoursAgo,
					uploadedAtDevice: threeHoursAgo,
					receivedAtServer: threeHoursAgo,
					clockSkewSec: 0,
					rawClockSkewSec: 0,
					offlineDelaySec: 0,
					gpsAvailable: true,
					latitude: -6.2001,
					longitude: 106.8167,
					accuracyM: 10,
					isMockLocation: false,
					locationId: loc.id,
					riskLevel: 'NORMAL',
					riskReasons: []
				}
			});

			// 1. Sinyal kembali: petugas mengambil dan langsung mengunggah foto online B sekarang
			const nowB = new Date();
			const onlinePhotoB = await uploadEvidence(adminActor, {
				meta: {
					purpose: 'CHECKOUT',
					captureSource: 'CAMERA',
					takenAtDevice: nowB.toISOString(),
					uploadedAtDevice: nowB.toISOString(),
					gpsAvailable: true,
					latitude: -6.20012,
					longitude: 106.81672,
					accuracyM: 8,
					isMockLocation: false,
					locationId: loc.id,
					mimeType: 'image/jpeg'
				},
				fileBuffer: VALID_JPEG
			});
			expect(onlinePhotoB.evidence.riskLevel).toBe('NORMAL');

			// 2. Sesaat kemudian, antrean sinkronisasi mengunggah foto offline A yang jujur diambil 90 menit lalu
			const takenOffline90mAgo = new Date(Date.now() - 90 * 60 * 1000);
			const uploadedNowA = new Date();
			const offlinePhotoA = await uploadEvidence(adminActor, {
				meta: {
					purpose: 'RETURN',
					captureSource: 'CAMERA',
					takenAtDevice: takenOffline90mAgo.toISOString(),
					uploadedAtDevice: uploadedNowA.toISOString(),
					gpsAvailable: true,
					latitude: -6.20015,
					longitude: 106.81675,
					accuracyM: 9,
					isMockLocation: false,
					locationId: loc.id,
					mimeType: 'image/jpeg'
				},
				fileBuffer: VALID_JPEG
			});

			expect(offlinePhotoA.evidence.riskLevel).toBe('NORMAL');
			expect(offlinePhotoA.evidence.riskReasons).toContain('OFFLINE_CAPTURE');
			expect(offlinePhotoA.evidence.riskReasons).not.toContain('CLOCK_SKEW');
			expect(offlinePhotoA.evidence.riskReasons).not.toContain('CLOCK_SKEW_LARGE');

			// 3. Sebaliknya, bila foto baru diklaim diambil 4 jam lalu (LEBIH TUA dari P0 yang sudah diterima server 3 jam lalu),
			//    urutan kausalitas melanggar bukti P0 -> wajib tetap ditandai CLOCK_SKEW_LARGE (SUSPICIOUS)!
			const backdatedBeforeP0 = new Date(Date.now() - 4 * 3600 * 1000);
			const forgedBackdated = await uploadEvidence(adminActor, {
				meta: {
					purpose: 'CHECKOUT',
					captureSource: 'CAMERA',
					takenAtDevice: backdatedBeforeP0.toISOString(),
					uploadedAtDevice: new Date().toISOString(),
					gpsAvailable: true,
					latitude: -6.20015,
					longitude: 106.81675,
					accuracyM: 9,
					isMockLocation: false,
					locationId: loc.id,
					mimeType: 'image/jpeg'
				},
				fileBuffer: VALID_JPEG
			});

			expect(forgedBackdated.evidence.riskLevel).toBe('SUSPICIOUS');
			expect(forgedBackdated.evidence.riskReasons).toContain('CLOCK_SKEW_LARGE');
		});
	});

	describe('[S-09] Penanganan Balapan P2002 Spesifik per Field & Unique Index Case-Insensitive Master Data', () => {
		it('mendaftarkan unique index case-insensitive di PostgreSQL dan memetakan balapan paralel P2002 di categoryService, locationService, userService, serta assetService menjadi AppError VALIDATION_ERROR berbahasa Indonesia jelas', async () => {
			const suffix = randomUUID().slice(0, 8);
			const pwdHash = await hashPassword('AuditS09!2026');
			const adminDb = await prisma.user.create({
				data: {
					name: `Admin S09 ${suffix}`,
					email: `admin-s09-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'ADMIN',
					isActive: true
				}
			});
			const adminActor: PolicyUser = { id: adminDb.id, role: 'ADMIN', isActive: true };

			// 1. Verifikasi keberadaan unique index case-insensitive di katalog PostgreSQL
			const pgIndexes = await prisma.$queryRaw<Array<{ indexname: string }>>`
				SELECT indexname
				FROM pg_indexes
				WHERE schemaname = 'public'
				  AND indexname IN (
				    'asset_serial_number_ci_unique',
				    'asset_code_ci_unique',
				    'category_name_ci_unique',
				    'location_name_ci_unique',
				    'user_email_ci_unique'
				  )
			`;
			const indexNames = pgIndexes.map((r) => r.indexname);
			expect(indexNames).toContain('asset_serial_number_ci_unique');
			expect(indexNames).toContain('asset_code_ci_unique');
			expect(indexNames).toContain('category_name_ci_unique');
			expect(indexNames).toContain('location_name_ci_unique');
			expect(indexNames).toContain('user_email_ci_unique');

			// 2. Balapan paralel createCategory dengan beda kapitalisasi -> tepat 1 sukses, 1 ditolak VALIDATION_ERROR field=name (bukan 500 P2002!)
			const catResults = await Promise.allSettled([
				createCategory(adminActor, {
					name: `Kategori Balap ${suffix}`,
					requiresApproval: false
				}),
				createCategory(adminActor, {
					name: `kategori balap ${suffix.toUpperCase()}`,
					requiresApproval: false
				})
			]);
			const catOk = catResults.filter((r) => r.status === 'fulfilled');
			const catFail = catResults.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
			expect(catOk).toHaveLength(1);
			expect(catFail).toHaveLength(1);
			expect(catFail[0].reason).toMatchObject({
				code: 'VALIDATION_ERROR',
				status: 400,
				details: { field: 'name' }
			});
			expect(String(catFail[0].reason.message)).toMatch(/kategori/i);

			// 3. Balapan paralel createLocation -> 1 sukses, 1 VALIDATION_ERROR field=name
			const locResults = await Promise.allSettled([
				createLocation(adminActor, {
					name: `Gedung Balap ${suffix}`,
					radiusM: 100,
					isActive: true
				}),
				createLocation(adminActor, {
					name: `GEDUNG BALAP ${suffix.toUpperCase()}`,
					radiusM: 100,
					isActive: true
				})
			]);
			const locOk = locResults.filter((r) => r.status === 'fulfilled');
			const locFail = locResults.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
			expect(locOk).toHaveLength(1);
			expect(locFail).toHaveLength(1);
			expect(locFail[0].reason).toMatchObject({
				code: 'VALIDATION_ERROR',
				status: 400,
				details: { field: 'name' }
			});
			expect(String(locFail[0].reason.message)).toMatch(/lokasi/i);

			// 4. Balapan paralel createUser -> 1 sukses, 1 VALIDATION_ERROR field=email
			const userResults = await Promise.allSettled([
				createUser(adminActor, {
					name: 'User Balap A',
					email: `balap-${suffix}@itam.local`,
					password: 'PasswordBalap!123',
					role: 'BORROWER',
					isActive: true
				}),
				createUser(adminActor, {
					name: 'User Balap B',
					email: `BALAP-${suffix.toUpperCase()}@ITAM.LOCAL`,
					password: 'PasswordBalap!123',
					role: 'BORROWER',
					isActive: true
				})
			]);
			const userOk = userResults.filter((r) => r.status === 'fulfilled');
			const userFail = userResults.filter(
				(r): r is PromiseRejectedResult => r.status === 'rejected'
			);
			expect(userOk).toHaveLength(1);
			expect(userFail).toHaveLength(1);
			expect(userFail[0].reason).toMatchObject({
				code: 'VALIDATION_ERROR',
				status: 400,
				details: { field: 'email' }
			});
			expect(String(userFail[0].reason.message)).toMatch(/email/i);

			// 5. Balapan paralel createAsset dengan serialNumber sama -> 1 sukses, 1 VALIDATION_ERROR field=serialNumber
			const createdCatId = (
				catOk[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof createCategory>>>
			).value.category.id;
			const snResults = await Promise.allSettled([
				createAsset(adminActor, {
					name: 'Laptop Balap SN 1',
					categoryId: createdCatId,
					serialNumber: `sn-race-${suffix}`
				}),
				createAsset(adminActor, {
					name: 'Laptop Balap SN 2',
					categoryId: createdCatId,
					serialNumber: `SN-RACE-${suffix.toUpperCase()}`
				})
			]);
			const snOk = snResults.filter((r) => r.status === 'fulfilled');
			const snFail = snResults.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
			expect(snOk).toHaveLength(1);
			expect(snFail).toHaveLength(1);
			expect(snFail[0].reason).toMatchObject({
				code: 'VALIDATION_ERROR',
				status: 400,
				details: { field: 'serialNumber' }
			});
			expect(String(snFail[0].reason.message)).toMatch(/nomor seri/i);
		});
	});

	describe('[S-10] Pencarian Kandidat Penerima Handover (>100 User) & Paginasi Halaman Admin Users', () => {
		it('menemukan kandidat penerima ke-105 lewat ?participantSearch= pada GET /api/v1/handovers (tanpa membocorkan email ke BORROWER) serta menyediakan UI pencarian penerima di /m/handovers dan paginasi di /admin/users', async () => {
			const suffix = randomUUID().slice(0, 8);
			const pwdHash = await hashPassword('AuditS10!2026');

			// Buat 105 user aktif berawalan "AAA..." hingga "ZZZ Target 105" agar user ZZZ berada di luar 100 pertama
			const bulkUsersData = Array.from({ length: 104 }, (_, idx) => ({
				name: `AAA Kandidat ${String(idx + 1).padStart(3, '0')} ${suffix}`,
				email: `aaa-s10-${idx + 1}-${suffix}@itam.local`,
				passwordHash: pwdHash,
				role: 'BORROWER' as const,
				isActive: true
			}));
			await prisma.user.createMany({ data: bulkUsersData });

			const target105 = await prisma.user.create({
				data: {
					name: `ZZZ Penerima SeratusLima ${suffix}`,
					email: `zzz-secret105-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'BORROWER',
					isActive: true
				}
			});

			const borrowerCallerDb = await prisma.user.create({
				data: {
					name: `Borrower Caller S10 ${suffix}`,
					email: `bor-caller-s10-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'BORROWER',
					isActive: true
				}
			});
			const borrowerCaller: PolicyUser = {
				id: borrowerCallerDb.id,
				role: 'BORROWER',
				isActive: true
			};

			// Tanpa participantSearch, ZZZ terpotong batas 100 user
			const defaultRes = await getHandoversHandler({
				url: new URL('http://localhost/api/v1/handovers?pageSize=5'),
				locals: { requestId: 'req-s10-def', user: borrowerCaller, sessionId: 'sid' }
			} as never);
			expect(defaultRes.status).toBe(200);
			const defaultBody = await defaultRes.json();
			expect(defaultBody.participants.length).toBe(100);
			expect(defaultBody.participants.some((p: { id: string }) => p.id === target105.id)).toBe(
				false
			);

			// Dengan ?participantSearch=SeratusLima, user ke-105 ditemukan dan emailnya tetap tidak bocor ke BORROWER
			const searchRes = await getHandoversHandler({
				url: new URL(
					`http://localhost/api/v1/handovers?pageSize=5&participantSearch=${encodeURIComponent(`SeratusLima ${suffix}`)}`
				),
				locals: { requestId: 'req-s10-src', user: borrowerCaller, sessionId: 'sid' }
			} as never);
			expect(searchRes.status).toBe(200);
			const searchBody = await searchRes.json();
			const found105 = searchBody.participants.find((p: { id: string }) => p.id === target105.id);
			expect(found105).toBeTruthy();
			expect(found105).not.toHaveProperty('email');

			// BORROWER juga tidak bisa melakukan probing email rahasia lewat participantSearch
			const emailProbeRes = await getHandoversHandler({
				url: new URL(
					`http://localhost/api/v1/handovers?pageSize=5&participantSearch=${encodeURIComponent(`zzz-secret105-${suffix}`)}`
				),
				locals: { requestId: 'req-s10-probe', user: borrowerCaller, sessionId: 'sid' }
			} as never);
			const emailProbeBody = await emailProbeRes.json();
			expect(emailProbeBody.participants.some((p: { id: string }) => p.id === target105.id)).toBe(
				false
			);

			// Verifikasi UI /m/handovers memiliki pencarian participantSearch via mobileApi & /admin/users memiliki kontrol paginasi
			const mobileHandoverSvelte = readFileSync(
				join(process.cwd(), 'src/routes/m/handovers/+page.svelte'),
				'utf8'
			);
			expect(mobileHandoverSvelte).toContain('participantSearch');

			const adminUsersSvelte = readFileSync(
				join(process.cwd(), 'src/routes/admin/users/+page.svelte'),
				'utf8'
			);
			expect(adminUsersSvelte).toContain('totalPages');
			expect(adminUsersSvelte).toContain('Sebelumnya');
			expect(adminUsersSvelte).toContain('Berikutnya');
		});
	});

	describe('[R-01 s.d. R-09] Perbaikan Temuan RENDAH Kode & Keamanan', () => {
		const VALID_JPEG = Buffer.from([
			0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00,
			0x48, 0x00, 0x48, 0x00, 0x00, 0xff, 0xd9
		]);

		it('[R-01, R-02, R-03] memeriksa auto-sync pendingCount + syncingCount > 0 di /m/+layout.svelte serta cache bertahap dan cooldown scan QR gagal di /m/scan/+page.svelte', () => {
			const layoutSrc = readFileSync(
				join(process.cwd(), 'src/routes/m/+layout.svelte'),
				'utf8'
			).replace(/\s+/g, ' ');
			expect(layoutSrc).toContain('queueSummary.pendingCount + queueSummary.syncingCount > 0');

			const scanSrc = readFileSync(
				join(process.cwd(), 'src/routes/m/scan/+page.svelte'),
				'utf8'
			).replace(/\s+/g, ' ');
			expect(scanSrc).toContain('hydrateRemainingOfflineAssetPages');
			expect(scanSrc).toContain('FAILED_SCAN_COOLDOWN_MS');
			expect(scanSrc).toContain('recentFailedScans');
		});

		it('[R-04] menolak expectedReturnAt di masa lalu pada createLoan, menerima pinjaman offline sah berdasarkan clientCreatedAt, dan menjaga input tanggal kosong di UI /m', async () => {
			const suffix = randomUUID().slice(0, 8);
			const pwdHash = await hashPassword('AuditR04!2026');
			const adminDb = await prisma.user.create({
				data: {
					name: `Admin R04 ${suffix}`,
					email: `admin-r04-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'ADMIN',
					isActive: true
				}
			});
			const adminActor: PolicyUser = { id: adminDb.id, role: 'ADMIN', isActive: true };

			const [cat, loc] = await Promise.all([
				prisma.category.create({
					data: { name: `Kat R04 ${suffix}`, requiresApproval: false }
				}),
				prisma.location.create({
					data: { name: `Lok R04 ${suffix}`, radiusM: 100, isActive: true }
				})
			]);

			const asset = await prisma.asset.create({
				data: {
					code: `AST-R04-${suffix.toUpperCase()}`,
					qrToken: `qr-r04-${randomUUID()}`,
					name: 'Proyektor Uji R04',
					categoryId: cat.id,
					homeLocationId: loc.id,
					status: 'AVAILABLE'
				}
			});

			const ev = await uploadEvidence(adminActor, {
				meta: {
					purpose: 'CHECKOUT',
					captureSource: 'CAMERA',
					takenAtDevice: new Date().toISOString(),
					gpsAvailable: false,
					isMockLocation: false,
					locationId: loc.id,
					mimeType: 'image/jpeg'
				},
				fileBuffer: VALID_JPEG
			});

			// 1. expectedReturnAt 2 jam di masa lalu -> ditolak 400 VALIDATION_ERROR
			await expect(
				createLoan(adminActor, {
					assetId: asset.id,
					evidenceId: ev.evidence.id,
					purpose: 'Pinjam Masa Lalu',
					expectedReturnAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString()
				})
			).rejects.toMatchObject({
				code: 'VALIDATION_ERROR',
				status: 400,
				details: { field: 'expectedReturnAt' }
			});

			// 2. Sync offline yang dibuat 6 jam lalu dengan expectedReturnAt 3 jam lalu (sah saat dibuat offline!) -> ACCEPTED
			const syncOpId = randomUUID();
			const syncBatch = await processSyncBatch(adminActor, {
				operations: [
					{
						clientOpId: syncOpId,
						type: 'LOAN_CREATE',
						clientCreatedAt: new Date(Date.now() - 6 * 3600 * 1000).toISOString(),
						payload: {
							assetId: asset.id,
							evidenceId: ev.evidence.id,
							purpose: 'Pinjam Offline Sah Saat Dibuat',
							expectedReturnAt: new Date(Date.now() - 3 * 3600 * 1000).toISOString()
						}
					}
				]
			});
			expect(syncBatch.results[0].status).toBe('ACCEPTED');

			// Bersihkan pinjaman aktif
			const activeItem = await prisma.loanItem.findFirstOrThrow({
				where: { assetId: asset.id, returnedAt: null }
			});
			const retEv = await uploadEvidence(adminActor, {
				meta: {
					purpose: 'RETURN',
					captureSource: 'CAMERA',
					takenAtDevice: new Date().toISOString(),
					gpsAvailable: false,
					isMockLocation: false,
					locationId: loc.id,
					mimeType: 'image/jpeg'
				},
				fileBuffer: VALID_JPEG
			});
			await returnLoanItem(adminActor, activeItem.id, {
				returnCondition: 'NORMAL',
				evidenceId: retEv.evidence.id
			});

			// 3. UI /m/assets/[code] dan /m/cart memvalidasi parsedReturnDate sebelum toISOString()
			const assetDetailSrc = readFileSync(
				join(process.cwd(), 'src/routes/m/assets/[code]/+page.svelte'),
				'utf8'
			);
			const cartSrc = readFileSync(join(process.cwd(), 'src/routes/m/cart/+page.svelte'), 'utf8');
			expect(assetDetailSrc).toContain('Number.isNaN(parsedReturnDate.getTime())');
			expect(cartSrc).toContain('Number.isNaN(parsedReturnDate.getTime())');
		});

		it('[R-05] memperlakukan filter to=YYYY-MM-DD secara inklusif sepanjang hari tersebut di listAuditLogs', async () => {
			const suffix = randomUUID().slice(0, 8);
			const pwdHash = await hashPassword('AuditR05!2026');
			const adminDb = await prisma.user.create({
				data: {
					name: `Admin R05 ${suffix}`,
					email: `admin-r05-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'ADMIN',
					isActive: true
				}
			});
			const adminActor: PolicyUser = { id: adminDb.id, role: 'ADMIN', isActive: true };

			const actionTag = `TEST_R05_${suffix.toUpperCase()}`;
			await prisma.auditLog.create({
				data: {
					actorId: adminActor.id,
					action: actionTag,
					entityType: 'SystemTest',
					entityId: suffix,
					createdAt: new Date('2026-11-28T15:45:00.000Z')
				}
			});

			const logs = await listAuditLogs(adminActor, {
				action: actionTag,
				from: '2026-11-28',
				to: '2026-11-28'
			});
			expect(logs.items.length).toBe(1);
			expect(logs.items[0].action).toBe(actionTag);
		});

		it('[R-06] menjamin idempotensi unggah foto Evidence terhadap retry jaringan via clientEvidenceKey di uploadEvidence dan syncManager', async () => {
			const suffix = randomUUID().slice(0, 8);
			const loc = await prisma.location.create({
				data: { name: `Lok R06 ${suffix}`, radiusM: 100, isActive: true }
			});

			// 1. Retry langsung ke POST /api/v1/evidence dengan clientEvidenceKey yang sama mengembalikan Evidence yang sama tanpa duplikat baris/berkas
			const evidenceKey = `op-${randomUUID()}:primary`;
			const makeReq = () =>
				new Request('http://localhost/api/v1/evidence', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						purpose: 'CHECKOUT',
						captureSource: 'CAMERA',
						takenAtDevice: new Date().toISOString(),
						gpsAvailable: false,
						locationId: loc.id,
						clientEvidenceKey: evidenceKey,
						imageBase64: VALID_JPEG.toString('base64')
					})
				});

			const res1 = await postEvidenceHandler({
				request: makeReq(),
				locals: { requestId: 'r06-1', user: officerActor, sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(res1.status).toBe(201);
			const body1 = await res1.json();

			const res2 = await postEvidenceHandler({
				request: makeReq(),
				locals: { requestId: 'r06-2', user: officerActor, sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(res2.status).toBe(200);
			const body2 = await res2.json();
			expect(body2.evidence.id).toBe(body1.evidence.id);

			const dbCount = await prisma.evidence.count({
				where: { clientEvidenceKey: evidenceKey }
			});
			expect(dbCount).toBe(1);

			// 2. syncManager menyertakan field clientEvidenceKey berbasis clientOpId saat mengunggah FormData ke /api/v1/evidence
			const queueStorage = createMemoryOfflineQueueStorage();
			const tokenStorage = createMemoryTokenStorage({
				accessToken: officerToken,
				refreshToken: 'rt-r06'
			});
			let seenClientEvidenceKey: string | null = null;

			const queued = await enqueueOfflineOperation(
				{
					userId: officerActor.id,
					type: 'SHIFT_CLOSE',
					label: 'Tutup Shift R06',
					payload: { shiftId: randomUUID(), items: [] },
					pendingEvidence: {
						purpose: 'HANDOVER',
						captureSource: 'CAMERA',
						takenAtDevice: new Date().toISOString(),
						gpsAvailable: false,
						latitude: null,
						longitude: null,
						accuracyM: null,
						isMockLocation: false,
						locationId: loc.id,
						imageBase64: VALID_JPEG.toString('base64'),
						mimeType: 'image/jpeg'
					}
				},
				queueStorage
			);

			const spyApi = createMobileApiClient({
				baseUrl: 'https://itam.internal',
				storage: tokenStorage,
				fetchFn: async (input, init) => {
					const url = String(input);
					if (url.endsWith('/api/v1/evidence')) {
						const fd = init?.body as FormData;
						seenClientEvidenceKey = (fd.get('clientEvidenceKey') as string) ?? null;
						return new Response(JSON.stringify({ evidence: { id: body1.evidence.id } }), {
							status: 201,
							headers: { 'content-type': 'application/json' }
						});
					}
					return new Response(
						JSON.stringify({
							results: [
								{
									clientOpId: queued.clientOpId,
									type: 'SHIFT_CLOSE',
									status: 'ACCEPTED',
									idempotentReplay: false,
									syncOperationId: randomUUID(),
									conflictReason: null
								}
							]
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } }
					);
				}
			});

			await syncPendingOperations({
				apiClient: spyApi,
				storage: queueStorage,
				userId: officerActor.id,
				force: true
			});
			expect(seenClientEvidenceKey).toBe(`${queued.clientOpId}:primary`);
		});

		it('[R-07, R-08] menjalankan verifyDummyPassword saat email login tidak ditemukan/nonaktif dan mem-cache hasil parseAllowedCorsOrigins', async () => {
			// R-07: Spy pada verifyDummyPassword saat email tidak terdaftar
			const spyDummy = vi.spyOn(passwordModule, 'verifyDummyPassword');
			try {
				await expect(
					loginUser({
						email: `tidak-ada-${randomUUID()}@itam.local`,
						password: 'PasswordSembarang123!',
						ip: '10.200.1.5'
					})
				).rejects.toMatchObject({ code: 'UNAUTHENTICATED', status: 401 });
				expect(spyDummy).toHaveBeenCalledTimes(1);
			} finally {
				spyDummy.mockRestore();
			}

			// R-08: Referensi Set yang sama dikembalikan dari cache selama CORS_ALLOWED_ORIGINS tidak berubah, dan wildcard tetap ditolak
			const firstSet = parseAllowedCorsOrigins();
			const secondSet = parseAllowedCorsOrigins();
			expect(secondSet).toBe(firstSet);
			expect(() => parseAllowedCorsOrigins('https://localhost,*')).toThrow(/wildcard/i);
		});

		it('[R-09] menyertakan pinjaman yang pernah ditangani OFFICER lewat Handover di listLoans dan getLoanDetail', async () => {
			const suffix = randomUUID().slice(0, 8);
			const pwdHash = await hashPassword('AuditR09!2026');
			const [borrowerDb, handlerOfficerDb, unrelatedOfficerDb] = await Promise.all([
				prisma.user.create({
					data: {
						name: `Borrower R09 ${suffix}`,
						email: `bor-r09-${suffix}@itam.local`,
						passwordHash: pwdHash,
						role: 'BORROWER',
						isActive: true
					}
				}),
				prisma.user.create({
					data: {
						name: `Officer Handler R09 ${suffix}`,
						email: `off-h-r09-${suffix}@itam.local`,
						passwordHash: pwdHash,
						role: 'OFFICER',
						isActive: true
					}
				}),
				prisma.user.create({
					data: {
						name: `Officer Unrelated R09 ${suffix}`,
						email: `off-u-r09-${suffix}@itam.local`,
						passwordHash: pwdHash,
						role: 'OFFICER',
						isActive: true
					}
				})
			]);

			const borrowerActor: PolicyUser = { id: borrowerDb.id, role: 'BORROWER', isActive: true };
			const handlerOfficer: PolicyUser = {
				id: handlerOfficerDb.id,
				role: 'OFFICER',
				isActive: true
			};
			const unrelatedOfficer: PolicyUser = {
				id: unrelatedOfficerDb.id,
				role: 'OFFICER',
				isActive: true
			};

			const [cat, loc] = await Promise.all([
				prisma.category.create({
					data: { name: `Kat R09 ${suffix}`, requiresApproval: false }
				}),
				prisma.location.create({
					data: { name: `Lok R09 ${suffix}`, radiusM: 100, isActive: true }
				})
			]);
			const asset = await prisma.asset.create({
				data: {
					code: `AST-R09-${suffix.toUpperCase()}`,
					qrToken: `qr-r09-${randomUUID()}`,
					name: 'Modem Lapangan R09',
					categoryId: cat.id,
					homeLocationId: loc.id,
					status: 'AVAILABLE'
				}
			});

			const ev = await uploadEvidence(borrowerActor, {
				meta: {
					purpose: 'CHECKOUT',
					captureSource: 'CAMERA',
					takenAtDevice: new Date().toISOString(),
					gpsAvailable: false,
					isMockLocation: false,
					locationId: loc.id,
					mimeType: 'image/jpeg'
				},
				fileBuffer: VALID_JPEG
			});

			// Borrower membuat sendiri peminjaman (createdById = borrower, borrowerId = borrower)
			const createdLoan = await createLoan(borrowerActor, {
				assetId: asset.id,
				evidenceId: ev.evidence.id,
				purpose: 'Tugas Lapangan R09',
				expectedReturnAt: new Date(Date.now() + 86400_000).toISOString()
			});

			// Handler Officer membuat penyerahan awal (giverId = handlerOfficer, receiverId = borrower)
			await createHandover(handlerOfficer, {
				loanId: createdLoan.loan.id,
				giverId: handlerOfficer.id,
				receiverId: borrowerActor.id,
				autoConfirmGiver: true
			});

			// Handler Officer sekarang berhak membaca detail & melihatnya di listLoans
			const detailForHandler = await getLoanDetail(handlerOfficer, createdLoan.loan.id);
			expect(detailForHandler.loan.id).toBe(createdLoan.loan.id);

			const listForHandler = await listLoans(handlerOfficer, { pageSize: 50 });
			expect(listForHandler.items.some((l) => l.id === createdLoan.loan.id)).toBe(true);

			// Officer lain yang tidak terlibat tetap ditolak FORBIDDEN di getLoanDetail dan tidak melihatnya di listLoans
			await expect(getLoanDetail(unrelatedOfficer, createdLoan.loan.id)).rejects.toMatchObject({
				code: 'FORBIDDEN',
				status: 403
			});
			const listForUnrelated = await listLoans(unrelatedOfficer, { pageSize: 50 });
			expect(listForUnrelated.items.some((l) => l.id === createdLoan.loan.id)).toBe(false);

			// Bersihkan pinjaman aktif agar tidak mengganggu test shift lain
			const retEv = await uploadEvidence(borrowerActor, {
				meta: {
					purpose: 'RETURN',
					captureSource: 'CAMERA',
					takenAtDevice: new Date().toISOString(),
					gpsAvailable: false,
					isMockLocation: false,
					locationId: loc.id,
					mimeType: 'image/jpeg'
				},
				fileBuffer: VALID_JPEG
			});
			await returnLoanItem(borrowerActor, createdLoan.loan.items[0].id, {
				returnCondition: 'NORMAL',
				evidenceId: retEv.evidence.id
			});
		});

		it('[R-11, R-12, R-14, R-15] memverifikasi dokumentasi ruang lingkup shift BR-12 di ASSUMPTIONS.md, hardening Dockerfile non-root + prune devDependencies, serta nama cookie & batasan single-instance di DEPLOY.md', () => {
			// R-11: docs/ASSUMPTIONS.md mendokumentasikan ruang lingkup seluruh LoanItem aktif sistem pada tutup shift BR-12
			const assumptionsDoc = readFileSync(join(process.cwd(), 'docs/ASSUMPTIONS.md'), 'utf8');
			expect(assumptionsDoc).toContain('getActiveOutstandingLoanItems');
			expect(assumptionsDoc).toContain('BR-12');

			// R-12: Dockerfile memangkas devDependencies namun menjaga prisma tetap tersedia di dependencies, serta memakai USER node
			const dockerfile = readFileSync(join(process.cwd(), 'Dockerfile'), 'utf8');
			expect(dockerfile).toContain('npm prune --omit=dev');
			expect(dockerfile).toContain('USER node');
			const pkgJson = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as {
				dependencies?: Record<string, string>;
				devDependencies?: Record<string, string>;
			};
			expect(pkgJson.dependencies?.prisma).toBeTruthy();
			expect(pkgJson.devDependencies?.prisma).toBeUndefined();

			// R-14 & R-15: docs/DEPLOY.md memakai nama cookie itam_access_token & itam_refresh_token serta mencatat batasan replicas: 1
			const deployDoc = readFileSync(join(process.cwd(), 'docs/DEPLOY.md'), 'utf8');
			expect(deployDoc).toContain('itam_access_token');
			expect(deployDoc).toContain('itam_refresh_token');
			expect(deployDoc).not.toContain('`itam_access`');
			expect(deployDoc).not.toContain('`itam_refresh`');
			expect(deployDoc).toContain('replicas: 1');
		});
	});
});
