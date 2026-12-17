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
});
