import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { prisma } from '../src/lib/server/db';
import type { PolicyUser } from '../src/lib/server/policy';
import { hashPassword } from '../src/lib/server/auth/password';
import {
	changeAssetSpecialStatus,
	createAsset,
	importAssetsFromCsv
} from '../src/lib/server/services/assetService';
import { createHandover } from '../src/lib/server/services/handoverService';
import { createLoan, returnLoanItem } from '../src/lib/server/services/loanService';
import { processSyncBatch } from '../src/lib/server/services/syncService';
import { GET as getHandoversHandler } from '../src/routes/api/v1/handovers/+server';
import { createMobileApiClient } from '../src/lib/client/api';
import { acquireSingleGpsPosition } from '../src/lib/client/geolocation';
import {
	createDefaultTokenStorage,
	createMemoryTokenStorage,
	getTokenStorage
} from '../src/lib/client/tokenStorage';
import {
	createMemoryOfflineQueueStorage,
	findCachedAssetByCodeOrQr,
	saveCachedAssetsList
} from '../src/lib/client/offlineQueue';
import { enqueueOfflineOperation, syncPendingOperations } from '../src/lib/client/syncManager';

describe('Regresi Temuan Audit Kritis & Tinggi (K-02, K-03, K-04, T-01, T-02, T-05, T-06, T-08)', () => {
	let adminActor: PolicyUser;
	let officerA: PolicyUser;
	let officerB: PolicyUser;
	let borrowerA: PolicyUser;
	let borrowerB: PolicyUser;
	let borrowerOutsider: PolicyUser;
	let normalCategoryId = '';
	let approvalCategoryId = '';
	let approvalCategoryName = '';
	let locationId = '';
	let locationName = '';

	async function createDummyEvidence(
		userId: string,
		purpose: 'CHECKOUT' | 'RETURN' | 'HANDOVER',
		takenAt = new Date()
	) {
		return prisma.evidence.create({
			data: {
				purpose,
				imageKey: `evidence/audit-reg-${randomUUID()}.jpg`,
				userId,
				takenAtDevice: takenAt,
				receivedAtServer: takenAt,
				gpsAvailable: true,
				latitude: -6.2,
				longitude: 106.8166,
				accuracyM: 10,
				isMockLocation: false,
				locationId,
				riskLevel: 'NORMAL'
			}
		});
	}

	beforeAll(async () => {
		await prisma.$connect();
		const suffix = randomUUID().slice(0, 8);
		const pwdHash = await hashPassword('AuditRegPass!2026');

		const [admin, offA, offB, borA, borB, borOut] = await Promise.all([
			prisma.user.create({
				data: {
					name: `Admin AuditReg ${suffix}`,
					email: `admin-auditreg-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'ADMIN',
					isActive: true
				}
			}),
			prisma.user.create({
				data: {
					name: `Officer A AuditReg ${suffix}`,
					email: `offa-auditreg-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'OFFICER',
					isActive: true
				}
			}),
			prisma.user.create({
				data: {
					name: `Officer B AuditReg ${suffix}`,
					email: `offb-auditreg-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'OFFICER',
					isActive: true
				}
			}),
			prisma.user.create({
				data: {
					name: `Borrower A AuditReg ${suffix}`,
					email: `bora-auditreg-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'BORROWER',
					isActive: true
				}
			}),
			prisma.user.create({
				data: {
					name: `Borrower B AuditReg ${suffix}`,
					email: `borb-auditreg-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'BORROWER',
					isActive: true
				}
			}),
			prisma.user.create({
				data: {
					name: `Borrower Outsider AuditReg ${suffix}`,
					email: `borout-auditreg-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'BORROWER',
					isActive: true
				}
			})
		]);

		adminActor = { id: admin.id, role: 'ADMIN', isActive: true };
		officerA = { id: offA.id, role: 'OFFICER', isActive: true };
		officerB = { id: offB.id, role: 'OFFICER', isActive: true };
		borrowerA = { id: borA.id, role: 'BORROWER', isActive: true };
		borrowerB = { id: borB.id, role: 'BORROWER', isActive: true };
		borrowerOutsider = { id: borOut.id, role: 'BORROWER', isActive: true };

		const [catNormal, catApproval, loc] = await Promise.all([
			prisma.category.create({
				data: {
					name: `Kategori Normal AuditReg ${suffix}`,
					requiresApproval: false
				}
			}),
			prisma.category.create({
				data: {
					name: `Kategori Approval AuditReg ${suffix}`,
					requiresApproval: true
				}
			}),
			prisma.location.create({
				data: {
					name: `Lokasi AuditReg ${suffix}`,
					latitude: -6.2,
					longitude: 106.8166,
					radiusM: 100,
					isActive: true
				}
			})
		]);

		normalCategoryId = catNormal.id;
		approvalCategoryId = catApproval.id;
		approvalCategoryName = catApproval.name;
		locationId = loc.id;
		locationName = loc.name;
	});

	afterAll(async () => {
		await prisma.$disconnect();
	});

	it('[K-02] BORROWER yang memanggil GET /api/v1/handovers?unconfirmedOnly=true TIDAK boleh melihat serah terima milik orang lain', async () => {
		const { asset } = await createAsset(adminActor, {
			name: 'Proyektor Uji K-02',
			categoryId: normalCategoryId,
			homeLocationId: locationId
		});
		const checkoutEv = await createDummyEvidence(borrowerA.id, 'CHECKOUT');
		const { loan } = await createLoan(borrowerA, {
			purpose: 'Seminar K-02',
			expectedReturnAt: new Date(Date.now() + 86400_000).toISOString(),
			items: [{ assetId: asset.id, checkoutEvidenceId: checkoutEv.id }]
		});

		const handoverEv = await createDummyEvidence(borrowerA.id, 'HANDOVER');
		const { handover: foreignHandover } = await createHandover(borrowerA, {
			loanId: loan.id,
			giverId: borrowerA.id,
			receiverId: borrowerB.id,
			evidenceId: handoverEv.id,
			autoConfirmGiver: true
		});

		// borrowerOutsider sama sekali bukan giver, bukan receiver, dan bukan borrower pada loan tersebut
		const url = new URL('http://localhost/api/v1/handovers?unconfirmedOnly=true&pageSize=100');
		const res = await getHandoversHandler({
			url,
			locals: {
				requestId: 'req-k02',
				user: {
					id: borrowerOutsider.id,
					name: 'Outsider',
					email: 'outsider@itam.local',
					role: 'BORROWER',
					isActive: true
				},
				sessionId: 'sess-k02'
			}
		} as never);

		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			items: Array<{ id: string }>;
			pagination: { total: number };
		};
		const leakedIds = body.items.map((h) => h.id);
		expect(leakedIds).not.toContain(foreignHandover.id);
		expect(body.pagination.total).toBe(0);

		// Sebaliknya, borrowerB (pihak penerima sah) tetap dapat melihat serah terima tersebut tanpa melihat email milik borrowerA
		const receiverRes = await getHandoversHandler({
			url,
			locals: {
				requestId: 'req-k02-receiver',
				user: {
					id: borrowerB.id,
					name: 'Borrower B',
					email: 'borb@itam.local',
					role: 'BORROWER',
					isActive: true
				},
				sessionId: 'sess-k02-receiver'
			}
		} as never);
		expect(receiverRes.status).toBe(200);
		const receiverBody = (await receiverRes.json()) as {
			items: Array<{ id: string; giver?: { id: string; email?: string } }>;
		};
		const matched = receiverBody.items.find((h) => h.id === foreignHandover.id);
		expect(matched).toBeDefined();
		expect(matched?.giver?.email).toBeUndefined();
	});

	it('[K-03] syncManager memperlakukan HTTP 413 dari proxy/server pada unggah foto sebagai retryable (tetap PENDING), bukan mematikan operasi menjadi REJECTED permanen', async () => {
		const queueStorage = createMemoryOfflineQueueStorage();
		const tokenStorage = createMemoryTokenStorage({
			accessToken: 'dummy-access-token',
			refreshToken: 'dummy-refresh-token'
		});

		const mockFetch413: typeof fetch = async (input) => {
			const urlObj = new URL(String(input));
			if (urlObj.pathname === '/api/v1/evidence') {
				return new Response(
					JSON.stringify({
						error: {
							code: 'VALIDATION_ERROR',
							message: 'Ukuran permintaan atau berkas melebihi batas maksimum yang diizinkan.'
						}
					}),
					{ status: 413, headers: { 'content-type': 'application/json' } }
				);
			}
			return new Response('{}', { status: 500 });
		};

		const apiClient = createMobileApiClient({
			baseUrl: 'http://itam.internal',
			storage: tokenStorage,
			fetchFn: mockFetch413
		});

		const tinyJpegBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
		const queued = await enqueueOfflineOperation(
			{
				userId: borrowerA.id,
				type: 'LOAN_CREATE',
				label: 'Pinjam Kamera Uji K-03 413',
				payload: {
					purpose: 'Uji K-03',
					expectedReturnAt: new Date(Date.now() + 86400_000).toISOString(),
					items: [{ assetId: randomUUID() }]
				},
				pendingEvidence: {
					purpose: 'CHECKOUT',
					captureSource: 'CAMERA',
					takenAtDevice: new Date().toISOString(),
					gpsAvailable: true,
					latitude: -6.2,
					longitude: 106.8166,
					accuracyM: 10,
					isMockLocation: false,
					locationId,
					imageBase64: `data:image/jpeg;base64,${tinyJpegBase64}`,
					mimeType: 'image/jpeg'
				}
			},
			queueStorage
		);

		await syncPendingOperations({
			apiClient,
			storage: queueStorage,
			userId: borrowerA.id,
			force: true
		});

		const afterSync = await queueStorage.getById(queued.clientOpId);
		expect(afterSync?.syncState).toBe('PENDING');
		expect(afterSync?.nextRetryAt).not.toBeNull();
	});

	it('[K-04] changeAssetSpecialStatus TIDAK boleh membiarkan barang BORROWED / PENDING_APPROVAL pindah ke AVAILABLE dengan LoanItem aktif yang mengunci barang selamanya', async () => {
		const { asset } = await createAsset(adminActor, {
			name: 'Laptop Uji K-04',
			categoryId: normalCategoryId,
			homeLocationId: locationId
		});
		const checkoutEv = await createDummyEvidence(borrowerA.id, 'CHECKOUT');
		await createLoan(borrowerA, {
			purpose: 'Uji K-04',
			expectedReturnAt: new Date(Date.now() + 86400_000).toISOString(),
			items: [{ assetId: asset.id, checkoutEvidenceId: checkoutEv.id }]
		});

		// Perubahan langsung BORROWED -> AVAILABLE lewat endpoint status khusus harus ditolak
		// (atau jika diizinkan, wajib menutup LoanItem aktif sehingga barang benar-benar bisa dipinjam kembali).
		let transitionRejected = false;
		try {
			await changeAssetSpecialStatus(adminActor, asset.id, {
				status: 'AVAILABLE',
				note: 'Admin salah klik Tersedia Kembali saat masih dipinjam'
			});
		} catch {
			transitionRejected = true;
		}

		if (!transitionRejected) {
			// Bila tidak ditolak, barang yang berstatus AVAILABLE wajib benar-benar bisa dipinjam lagi tanpa terkunci!
			const nextCheckoutEv = await createDummyEvidence(borrowerB.id, 'CHECKOUT');
			const { loan: secondLoan } = await createLoan(borrowerB, {
				purpose: 'Pinjam Ulang K-04',
				expectedReturnAt: new Date(Date.now() + 86400_000).toISOString(),
				items: [{ assetId: asset.id, checkoutEvidenceId: nextCheckoutEv.id }]
			});
			expect(secondLoan.status).toBe('ACTIVE');
		}

		expect(transitionRejected).toBe(true);

		// Kasus PENDING_APPROVAL -> AVAILABLE lewat changeAssetSpecialStatus juga wajib ditolak agar diselesaikan lewat Setujui/Tolak
		const { asset: pendingAsset } = await createAsset(adminActor, {
			name: 'Laptop Approval Uji K-04',
			categoryId: approvalCategoryId,
			homeLocationId: locationId
		});
		const pendingEv = await createDummyEvidence(borrowerA.id, 'CHECKOUT');
		await createLoan(borrowerA, {
			purpose: 'Uji K-04 Pending Approval',
			expectedReturnAt: new Date(Date.now() + 86400_000).toISOString(),
			items: [{ assetId: pendingAsset.id, checkoutEvidenceId: pendingEv.id }]
		});

		await expect(
			changeAssetSpecialStatus(adminActor, pendingAsset.id, {
				status: 'AVAILABLE',
				note: 'Paksa tersedia tanpa tolak pinjaman'
			})
		).rejects.toMatchObject({
			code: 'INVALID_STATUS_TRANSITION',
			status: 422
		});
	});

	it('[T-01] LOAN_RETURN offline dari cache daftar barang (saveCachedAssetsList -> findCachedAssetByCodeOrQr) TIDAK boleh menutup pinjaman baru peminjam lain saat petugas mengisi form 25 detik setelah memotret', async () => {
		const { asset } = await createAsset(adminActor, {
			name: 'Kamera Uji T-01',
			categoryId: normalCategoryId,
			homeLocationId: locationId
		});

		const t0 = Date.now() - 120_000; // 2 menit lalu

		// 1. Peminjam A meminjam barang pada T0 - 60 detik
		const evCheckoutA = await createDummyEvidence(borrowerA.id, 'CHECKOUT', new Date(t0 - 60_000));
		const { loan: loanA } = await createLoan(borrowerA, {
			purpose: 'Pinjaman Awal A (T-01)',
			expectedReturnAt: new Date(t0 + 86400_000).toISOString(),
			items: [{ assetId: asset.id, checkoutEvidenceId: evCheckoutA.id }]
		});

		// 2. HP Petugas A sempat memuat cache daftar barang saat online (ketika barang dipegang Peminjam A), lalu masuk area sinyal mati
		saveCachedAssetsList([
			{
				id: asset.id,
				code: asset.code,
				name: asset.name,
				status: 'BORROWED',
				serialNumber: null,
				currentHolder: 'Borrower A'
			}
		]);
		const cachedScan = findCachedAssetByCodeOrQr(asset.code);
		expect(cachedScan).not.toBeNull();

		// 3. Petugas A memotret barang pengembalian Peminjam A pada T0, lalu mengisi catatan/checklist selama 25 detik dan menekan Kirim pada T0 + 25 detik
		const evOfflineReturnOfficerA = await createDummyEvidence(officerA.id, 'RETURN', new Date(t0));

		// 4. Sementara HP Petugas A masih offline, Petugas B mengembalikan pinjaman A secara online pada T0 + 10 detik,
		//    lalu Peminjam B meminjam barang tersebut pada T0 + 15 detik
		const evOnlineReturnOfficerB = await createDummyEvidence(
			officerB.id,
			'RETURN',
			new Date(t0 + 10_000)
		);
		await returnLoanItem(officerB, loanA.items[0].id, {
			returnCondition: 'NORMAL',
			evidenceId: evOnlineReturnOfficerB.id
		});

		const evCheckoutB = await createDummyEvidence(borrowerB.id, 'CHECKOUT', new Date(t0 + 15_000));
		const syncLoanB = await processSyncBatch(borrowerB, {
			operations: [
				{
					clientOpId: `op-loan-b-${randomUUID()}`,
					type: 'LOAN_CREATE',
					clientCreatedAt: new Date(t0 + 15_000).toISOString(),
					payload: {
						purpose: 'Pinjaman Baru B (T-01)',
						expectedReturnAt: new Date(t0 + 86400_000).toISOString(),
						items: [{ assetId: asset.id, checkoutEvidenceId: evCheckoutB.id }]
					}
				}
			]
		});
		expect(syncLoanB.results[0].status).toBe('ACCEPTED');

		// 5. HP Petugas A kembali online dan menyinkronkan payload LOAN_RETURN persis seperti yang dibentuk /m/assets/[code]/+page.svelte:470-478
		const syncReturnA = await processSyncBatch(officerA, {
			operations: [
				{
					clientOpId: `op-ret-a-${randomUUID()}`,
					type: 'LOAN_RETURN',
					clientCreatedAt: new Date(t0 + 25_000).toISOString(),
					payload: {
						...(cachedScan?.activeLoanItem?.id ? { loanItemId: cachedScan.activeLoanItem.id } : {}),
						assetId: asset.id,
						returnCondition: 'NORMAL',
						evidenceId: evOfflineReturnOfficerA.id
					}
				}
			]
		});

		// Pinjaman milik Peminjam B TIDAK BOLEH ditutup oleh operasi offline Petugas A; wajib CONFLICT!
		expect(syncReturnA.results[0].status).toBe('CONFLICT');
		const freshAsset = await prisma.asset.findUniqueOrThrow({ where: { id: asset.id } });
		expect(freshAsset.status).toBe('BORROWED');
	});

	it('[T-02] Layar lapangan (/m/*) tidak boleh meng-hardcode isMockLocation: false, helper geolocation meneruskan flag mock native, dan keterbatasan plugin standar tercatat di docs/DEVIATIONS.md', async () => {
		const assetPageSrc = readFileSync(
			resolve(process.cwd(), 'src/routes/m/assets/[code]/+page.svelte'),
			'utf8'
		);
		const handoverPageSrc = readFileSync(
			resolve(process.cwd(), 'src/routes/m/handovers/+page.svelte'),
			'utf8'
		);
		const deviationsDoc = readFileSync(resolve(process.cwd(), 'docs/DEVIATIONS.md'), 'utf8');

		const hasHardcodedFalseInForms =
			/isMockLocation:\s*false/.test(assetPageSrc) ||
			/isMockLocation:\s*false/.test(handoverPageSrc);
		const documentsMockLocationLimitation = /isMockLocation|isFromMockProvider|mock location/i.test(
			deviationsDoc
		);

		expect(hasHardcodedFalseInForms).toBe(false);
		expect(documentsMockLocationLimitation).toBe(true);

		const prevWindow = (globalThis as { window?: unknown }).window;
		(globalThis as { window?: unknown }).window = {
			Capacitor: {
				isNativePlatform: () => true,
				Plugins: {
					ItamMockLocation: {
						getCurrentPosition: async () => ({
							coords: {
								latitude: -6.201,
								longitude: 106.817,
								accuracy: 5,
								mocked: true
							}
						})
					}
				}
			}
		};

		try {
			const reading = await acquireSingleGpsPosition();
			expect(reading).not.toBeNull();
			expect(reading?.gpsAvailable).toBe(true);
			expect(reading?.isMockLocation).toBe(true);
			expect(reading?.mockSignalAvailable).toBe(true);
		} finally {
			if (prevWindow === undefined) {
				delete (globalThis as { window?: unknown }).window;
			} else {
				(globalThis as { window?: unknown }).window = prevWindow;
			}
		}
	});

	it('[T-05] importAssetsFromCsv mode commit mengonfigurasi timeout transaksi / batching dan tidak menjalankan kueri pencari kode berulang per baris pada impor CSV besar', async () => {
		// Buat 350 baris CSV unik untuk menguji ketahanan transaksi impor CSV ukuran sedang/besar
		const header = 'name,category,serialNumber,homeLocation,purchasedAt,notes';
		const batchPrefix = `SN-T05-${randomUUID().slice(0, 6)}`;
		const lines = [header];
		for (let i = 1; i <= 350; i++) {
			lines.push(
				`Barang Impor Massal ${i},${approvalCategoryName},${batchPrefix}-${String(i).padStart(4, '0')},${locationName},2026-01-15,Catatan impor ${i}`
			);
		}
		const csvText = lines.join('\n');

		// Verifikasi juga secara struktural bahwa transaksi commit impor CSV tidak dibiarkan memakai timeout default 5000ms tanpa opsi/batching
		const assetServiceSrc = readFileSync(
			resolve(process.cwd(), 'src/lib/server/services/assetService.ts'),
			'utf8'
		);
		const commitIdx = assetServiceSrc.indexOf('// Mode commit:');
		expect(commitIdx).toBeGreaterThan(0);
		const commitBlock = assetServiceSrc.slice(commitIdx);
		const hasExplicitTxOptionsOrBatching =
			/CSV_IMPORT_TX_OPTIONS|DEFAULT_TX_OPTIONS|timeout\s*:/.test(commitBlock) &&
			!/generateNextAssetCode\(tx\)/.test(commitBlock);

		expect(hasExplicitTxOptionsOrBatching).toBe(true);

		const res = await importAssetsFromCsv(adminActor, {
			csvText,
			mode: 'commit'
		});
		expect(res.createdCount).toBe(350);
		const uniqueCodes = new Set(res.createdAssets?.map((a) => a.code) ?? []);
		expect(uniqueCodes.size).toBe(350);
	});

	it('[T-06] changeAssetSpecialStatus (mis. AVAILABLE -> LOST -> AVAILABLE) TIDAK boleh menimpa catatan master barang (Asset.notes)', async () => {
		const originalMasterNotes = 'Kelengkapan bawaan: Charger 65W original, tas hitam, dongle LAN';
		const { asset } = await createAsset(adminActor, {
			name: 'Laptop Master Notes T-06',
			categoryId: normalCategoryId,
			homeLocationId: locationId,
			notes: originalMasterNotes
		});

		await changeAssetSpecialStatus(adminActor, asset.id, {
			status: 'LOST',
			note: 'Tidak ditemukan di ruang seminar setelah acara selesai'
		});

		const afterLost = await prisma.asset.findUniqueOrThrow({ where: { id: asset.id } });
		expect(afterLost.notes).toBe(originalMasterNotes);

		await changeAssetSpecialStatus(adminActor, asset.id, {
			status: 'AVAILABLE',
			note: 'Ditemukan kembali oleh petugas kebersihan gedung'
		});

		const afterRecovered = await prisma.asset.findUniqueOrThrow({ where: { id: asset.id } });
		expect(afterRecovered.notes).toBe(originalMasterNotes);

		const latestStatusLog = await prisma.auditLog.findFirst({
			where: {
				entityType: 'Asset',
				entityId: asset.id,
				action: 'ASSET_STATUS_CHANGED'
			},
			orderBy: { createdAt: 'desc' }
		});
		expect((latestStatusLog?.after as { note?: string } | null)?.note).toBe(
			'Ditemukan kembali oleh petugas kebersihan gedung'
		);
	});

	it('[T-08] Pada runtime native Capacitor (isNativePlatform === true) tanpa global window.Capacitor.Plugins.Preferences, penyimpanan token TIDAK boleh jatuh diam-diam ke sessionStorage WebView', async () => {
		const prevWindow = (globalThis as { window?: unknown }).window;
		const sessionStore = new Map<string, string>();

		(globalThis as { window?: unknown }).window = {
			Capacitor: {
				isNativePlatform: () => true
				// Capacitor 3+ / 7 tanpa import eksplisit '@capacitor/preferences' tidak menjamin window.Capacitor.Plugins.Preferences terisi
			},
			sessionStorage: {
				getItem: (k: string) => sessionStore.get(k) ?? null,
				setItem: (k: string, v: string) => {
					sessionStore.set(k, v);
				},
				removeItem: (k: string) => {
					sessionStore.delete(k);
				},
				key: (idx: number) => Array.from(sessionStore.keys())[idx] ?? null,
				get length() {
					return sessionStore.size;
				}
			}
		};

		try {
			const defaultStorage = getTokenStorage();
			await defaultStorage.clearTokens();
			await defaultStorage.setTokens({
				accessToken: 'native-access-jwt',
				refreshToken: 'native-refresh-opaque'
			});

			// Di APK native Capacitor, refresh token TIDAK boleh tersimpan di sessionStorage sementara milik WebView
			expect(sessionStore.has('itam_mobile_tokens_v1')).toBe(false);

			// Verifikasi persistensi lintas cold-restart APK melalui bridge nativePromise Preferences Capacitor 7
			const nativePrefsStore = new Map<string, string>();
			(
				(globalThis as { window?: { Capacitor?: Record<string, unknown> } }).window!.Capacitor!
			).nativePromise = async (
				pluginName: string,
				methodName: string,
				options?: { key?: string; value?: string }
			) => {
				if (pluginName !== 'Preferences' || !options?.key) return null;
				if (methodName === 'get') return { value: nativePrefsStore.get(options.key) ?? null };
				if (methodName === 'set' && typeof options.value === 'string') {
					nativePrefsStore.set(options.key, options.value);
					return;
				}
				if (methodName === 'remove') {
					nativePrefsStore.delete(options.key);
					return;
				}
				return null;
			};

			const writerStorage = createDefaultTokenStorage();
			await writerStorage.setTokens({
				accessToken: 'persisted-access-jwt',
				refreshToken: 'persisted-refresh-opaque'
			});
			expect(sessionStore.has('itam_mobile_tokens_v1')).toBe(false);
			expect(nativePrefsStore.has('itam_mobile_tokens_v1')).toBe(true);

			const coldRestartStorage = createDefaultTokenStorage();
			expect(await coldRestartStorage.getTokens()).toEqual({
				accessToken: 'persisted-access-jwt',
				refreshToken: 'persisted-refresh-opaque'
			});
		} finally {
			if (prevWindow === undefined) {
				delete (globalThis as { window?: unknown }).window;
			} else {
				(globalThis as { window?: unknown }).window = prevWindow;
			}
		}
	});
});
