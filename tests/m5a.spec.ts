import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { prisma } from '../src/lib/server/db';
import { can, type PolicyUser } from '../src/lib/server/policy';
import { hashPassword } from '../src/lib/server/auth/password';
import { loginUser } from '../src/lib/server/auth/service';
import { createAsset } from '../src/lib/server/services/assetService';
import { createLoan, returnLoanItem } from '../src/lib/server/services/loanService';
import { deletePrivateEvidenceFile } from '../src/lib/server/storage';
import { POST as evidencePostHandler } from '../src/routes/api/v1/evidence/+server';
import { POST as syncPostHandler } from '../src/routes/api/v1/sync/+server';
import { POST as cancelLoanPostHandler } from '../src/routes/api/v1/loans/[id]/cancel/+server';
import { createMobileApiClient } from '../src/lib/client/api';
import { createMemoryTokenStorage } from '../src/lib/client/tokenStorage';
import { createMemoryOfflineQueueStorage } from '../src/lib/client/offlineQueue';
import { syncPendingOperations } from '../src/lib/client/syncManager';
import {
	addCartItem,
	clearCart,
	enqueueCartCheckoutOperation,
	getCartItems,
	setCartItemPhoto
} from '../src/lib/client/cart';

describe('M5-A: Keranjang Multi-Barang Offline, Foto Kerusakan (S-03), Pembatalan Pinjaman, & Tiket Perbaikan', () => {
	let adminActor: PolicyUser;
	let officerActor: PolicyUser;
	let borrowerA: PolicyUser;
	let borrowerAEmail = '';
	let borrowerB: PolicyUser;
	let normalCategoryId = '';
	let approvalCategoryId = '';
	let locationId = '';
	const plainPassword = 'M5aPass!2026';
	const createdEvidenceKeys: string[] = [];

	async function mintEvidence(
		userId: string,
		purpose: 'CHECKOUT' | 'RETURN' | 'DAMAGE' | 'HANDOVER' | 'MAINTENANCE' | 'TICKET'
	) {
		return prisma.evidence.create({
			data: {
				purpose,
				imageKey: `evidence/m5a-${purpose.toLowerCase()}-${randomUUID()}.jpg`,
				userId,
				takenAtDevice: new Date(),
				receivedAtServer: new Date(),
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
		const pwdHash = await hashPassword(plainPassword);

		const [admin, officer, borA, borB] = await Promise.all([
			prisma.user.create({
				data: {
					name: `Admin M5A ${suffix}`,
					email: `admin-m5a-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'ADMIN',
					isActive: true
				}
			}),
			prisma.user.create({
				data: {
					name: `Officer M5A ${suffix}`,
					email: `officer-m5a-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'OFFICER',
					isActive: true
				}
			}),
			prisma.user.create({
				data: {
					name: `Borrower A M5A ${suffix}`,
					email: `bora-m5a-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'BORROWER',
					isActive: true
				}
			}),
			prisma.user.create({
				data: {
					name: `Borrower B M5A ${suffix}`,
					email: `borb-m5a-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'BORROWER',
					isActive: true
				}
			})
		]);

		adminActor = { id: admin.id, role: 'ADMIN', isActive: true };
		officerActor = { id: officer.id, role: 'OFFICER', isActive: true };
		borrowerA = { id: borA.id, role: 'BORROWER', isActive: true };
		borrowerAEmail = borA.email;
		borrowerB = { id: borB.id, role: 'BORROWER', isActive: true };

		const [catNormal, catApproval, loc] = await Promise.all([
			prisma.category.create({
				data: {
					name: `Kategori Normal M5A ${suffix}`,
					requiresApproval: false,
					maintenanceIntervalDays: 180
				}
			}),
			prisma.category.create({
				data: {
					name: `Kategori Approval M5A ${suffix}`,
					requiresApproval: true
				}
			}),
			prisma.location.create({
				data: {
					name: `Lokasi M5A ${suffix}`,
					latitude: -6.2,
					longitude: 106.8166,
					radiusM: 100,
					isActive: true
				}
			})
		]);

		normalCategoryId = catNormal.id;
		approvalCategoryId = catApproval.id;
		locationId = loc.id;
	});

	afterAll(async () => {
		for (const key of createdEvidenceKeys) {
			await deletePrivateEvidenceFile(key);
		}
		await prisma.$disconnect();
	});

	describe('1. Kebijakan can(...) Baru & Alias Kompatibilitas Mundur (M5-A)', () => {
		it('mempertahankan ticket:create dan ticket:manage sekaligus mendukung alias maintenance:*', () => {
			expect(can(adminActor, 'ticket:create')).toBe(true);
			expect(can(officerActor, 'ticket:create')).toBe(true);
			expect(can(borrowerA, 'ticket:create')).toBe(false);

			expect(can(adminActor, 'maintenance:create')).toBe(true);
			expect(can(officerActor, 'maintenance:create')).toBe(true);
			expect(can(borrowerA, 'maintenance:create')).toBe(false);

			expect(can(adminActor, 'ticket:manage')).toBe(true);
			expect(can(officerActor, 'ticket:manage')).toBe(false);
			expect(can(adminActor, 'maintenance:manage')).toBe(true);
			expect(can(officerActor, 'maintenance:manage')).toBe(false);

			expect(can(adminActor, 'maintenance:read')).toBe(true);
			expect(can(officerActor, 'maintenance:read')).toBe(true);
			expect(can(borrowerA, 'maintenance:read')).toBe(false);
		});
	});

	describe('2. S-03 (BR-09): Foto Detail Kerusakan (purpose = DAMAGE) Wajib Saat Pengembalian DAMAGED', () => {
		it('menolak pengembalian DAMAGED tanpa damageEvidenceId (400), menolak purpose salah, menyimpan damageEvidenceId unik, dan menolak pakai-ulang foto DAMAGE', async () => {
			const { asset } = await createAsset(adminActor, {
				name: 'Proyektor Uji S-03',
				categoryId: normalCategoryId,
				homeLocationId: locationId
			});
			const checkoutEv = await mintEvidence(borrowerA.id, 'CHECKOUT');
			const { loan } = await createLoan(borrowerA, {
				purpose: 'Seminar Uji S-03',
				expectedReturnAt: new Date(Date.now() + 86400_000).toISOString(),
				items: [{ assetId: asset.id, checkoutEvidenceId: checkoutEv.id }]
			});
			const loanItemId = loan.items[0].id;
			const returnEv = await mintEvidence(borrowerA.id, 'RETURN');

			// 1. Tanpa damageEvidenceId -> ditolak 400 (EVIDENCE_REQUIRED / VALIDATION_ERROR)
			await expect(
				returnLoanItem(borrowerA, loanItemId, {
					returnCondition: 'DAMAGED',
					evidenceId: returnEv.id,
					damageNote: 'Kaca lensa depan retak halus'
				})
			).rejects.toMatchObject({ status: 400 });

			// 2. damageEvidenceId dikirim tetapi ber-purpose RETURN (bukan DAMAGE) -> ditolak 400 VALIDATION_ERROR
			const wrongPurposeEv = await mintEvidence(borrowerA.id, 'RETURN');
			await expect(
				returnLoanItem(borrowerA, loanItemId, {
					returnCondition: 'DAMAGED',
					evidenceId: returnEv.id,
					damageEvidenceId: wrongPurposeEv.id,
					damageNote: 'Kaca lensa depan retak halus'
				})
			).rejects.toMatchObject({ code: 'VALIDATION_ERROR', status: 400 });

			// 3. damageEvidenceId ber-purpose DAMAGE milik pelaku -> sukses tersimpan di LoanItem.damageEvidenceId
			const damageEv = await mintEvidence(borrowerA.id, 'DAMAGE');
			const returned = await returnLoanItem(borrowerA, loanItemId, {
				returnCondition: 'DAMAGED',
				evidenceId: returnEv.id,
				damageEvidenceId: damageEv.id,
				damageNote: 'Kaca lensa depan retak halus'
			});

			expect(returned.asset.status).toBe('DAMAGED');
			expect(returned.loanItem.damageEvidenceId).toBe(damageEv.id);

			// 4. Foto DAMAGE yang sama tidak boleh dipakai ulang untuk pengembalian barang rusak lainnya
			const { asset: asset2 } = await createAsset(adminActor, {
				name: 'Speaker Uji S-03 Kedua',
				categoryId: normalCategoryId,
				homeLocationId: locationId
			});
			const checkoutEv2 = await mintEvidence(borrowerB.id, 'CHECKOUT');
			const { loan: loan2 } = await createLoan(borrowerB, {
				purpose: 'Acara Uji S-03 Kedua',
				expectedReturnAt: new Date(Date.now() + 86400_000).toISOString(),
				items: [{ assetId: asset2.id, checkoutEvidenceId: checkoutEv2.id }]
			});
			const returnEv2 = await mintEvidence(officerActor.id, 'RETURN');

			// Bahkan bila diunggah ulang oleh pemilik foto yang sama (borrowerA mencoba pakai damageEv di pinjaman lain miliknya)
			const { asset: asset3 } = await createAsset(adminActor, {
				name: 'Mic Uji S-03 Ketiga',
				categoryId: normalCategoryId,
				homeLocationId: locationId
			});
			const checkoutEv3 = await mintEvidence(borrowerA.id, 'CHECKOUT');
			const { loan: loan3 } = await createLoan(borrowerA, {
				purpose: 'Acara Uji S-03 Ketiga',
				expectedReturnAt: new Date(Date.now() + 86400_000).toISOString(),
				items: [{ assetId: asset3.id, checkoutEvidenceId: checkoutEv3.id }]
			});
			const returnEv3 = await mintEvidence(borrowerA.id, 'RETURN');

			await expect(
				returnLoanItem(borrowerA, loan3.items[0].id, {
					returnCondition: 'DAMAGED',
					evidenceId: returnEv3.id,
					damageEvidenceId: damageEv.id,
					damageNote: 'Coba pakai ulang foto kerusakan lama'
				})
			).rejects.toMatchObject({ code: 'DUPLICATE_OPERATION', status: 409 });

			// Cleanup loan2 dengan kondisi normal
			await returnLoanItem(officerActor, loan2.items[0].id, {
				returnCondition: 'NORMAL',
				evidenceId: returnEv2.id
			});
			expect(approvalCategoryId).toBeTruthy();
		});
	});

	describe('3. S-11 + /m/cart: Keranjang Multi-Barang Offline dengan Foto Bukti Unik per Item', () => {
		it('mengelola keranjang, mengunggah foto CHECKOUT terpisah untuk tiap barang, dan ACCEPTED di POST /api/v1/sync tanpa DUPLICATE_OPERATION', async () => {
			clearCart();

			const [{ asset: itemA }, { asset: itemB }] = await Promise.all([
				createAsset(adminActor, {
					name: 'Laptop Keranjang A',
					categoryId: normalCategoryId,
					homeLocationId: locationId,
					accessories: [{ name: 'Charger USB-C', quantity: 1 }]
				}),
				createAsset(adminActor, {
					name: 'Proyektor Keranjang B',
					categoryId: normalCategoryId,
					homeLocationId: locationId,
					accessories: [{ name: 'Kabel HDMI', quantity: 1 }]
				})
			]);

			const added1 = addCartItem({
				assetId: itemA.id,
				code: itemA.code,
				name: itemA.name,
				requiresApproval: false,
				accessories: [{ name: 'Charger USB-C', quantity: 1 }]
			});
			expect(added1.added).toBe(true);

			// Menolak barang duplikat di keranjang yang sama
			const dup = addCartItem({
				assetId: itemA.id,
				code: itemA.code,
				name: itemA.name,
				requiresApproval: false,
				accessories: []
			});
			expect(dup.added).toBe(false);

			const added2 = addCartItem({
				assetId: itemB.id,
				code: itemB.code,
				name: itemB.name,
				requiresApproval: false,
				accessories: [{ name: 'Kabel HDMI', quantity: 1 }]
			});
			expect(added2.added).toBe(true);
			expect(getCartItems()).toHaveLength(2);

			const queueStorage = createMemoryOfflineQueueStorage();

			// Menolak checkout keranjang bila salah satu barang belum difoto
			await expect(
				enqueueCartCheckoutOperation(
					{
						userId: borrowerA.id,
						purpose: 'Seminar Multi Barang',
						purposeNote: 'Aula Utama',
						expectedReturnAt: new Date(Date.now() + 86400_000).toISOString(),
						gpsAvailable: true,
						latitude: -6.2,
						longitude: 106.8166,
						accuracyM: 9,
						isMockLocation: false,
						locationId
					},
					queueStorage
				)
			).rejects.toThrow(/foto/i);

			const validJpegBase64A = `data:image/jpeg;base64,${Buffer.from([
				0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9
			]).toString('base64')}`;
			const validJpegBase64B = `data:image/jpeg;base64,${Buffer.from([
				0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x02, 0xff, 0xd9
			]).toString('base64')}`;

			setCartItemPhoto(itemA.id, {
				imageBase64: validJpegBase64A,
				takenAtDevice: new Date().toISOString()
			});
			setCartItemPhoto(itemB.id, {
				imageBase64: validJpegBase64B,
				takenAtDevice: new Date().toISOString()
			});

			const queued = await enqueueCartCheckoutOperation(
				{
					userId: borrowerA.id,
					purpose: 'Seminar Multi Barang',
					purposeNote: 'Aula Utama',
					expectedReturnAt: new Date(Date.now() + 86400_000).toISOString(),
					gpsAvailable: true,
					latitude: -6.2,
					longitude: 106.8166,
					accuracyM: 9,
					isMockLocation: false,
					locationId
				},
				queueStorage
			);

			expect(getCartItems()).toHaveLength(0);

			const loginRes = await loginUser({
				email: borrowerAEmail,
				password: plainPassword,
				ip: '127.0.0.1'
			});
			const tokenStorage = createMemoryTokenStorage({
				accessToken: loginRes.accessToken,
				refreshToken: loginRes.refreshToken
			});

			let evidenceUploadCalls = 0;
			const localUser = {
				id: borrowerA.id,
				name: 'Borrower A',
				email: borrowerAEmail,
				role: 'BORROWER' as const,
				isActive: true
			};

			const mockFetch: typeof fetch = async (input, init) => {
				const urlObj = new URL(String(input));
				const req = new Request(urlObj.toString(), {
					method: init?.method ?? 'POST',
					headers: init?.headers,
					body: init?.body as BodyInit
				});

				if (urlObj.pathname === '/api/v1/evidence') {
					evidenceUploadCalls += 1;
					const res = await evidencePostHandler({
						url: urlObj,
						request: req,
						locals: {
							requestId: `req-ev-${evidenceUploadCalls}`,
							user: localUser,
							sessionId: loginRes.sessionId
						},
						getClientAddress: () => '127.0.0.1'
					} as never);
					if (res.status === 201) {
						const cloned = await res.clone().json();
						if (cloned?.evidence?.imageKey) {
							createdEvidenceKeys.push(cloned.evidence.imageKey);
						}
					}
					return res;
				}

				if (urlObj.pathname === '/api/v1/sync') {
					return syncPostHandler({
						url: urlObj,
						request: req,
						locals: { requestId: 'req-sync-cart', user: localUser, sessionId: loginRes.sessionId },
						getClientAddress: () => '127.0.0.1'
					} as never);
				}

				return new Response('{}', { status: 404 });
			};

			const apiClient = createMobileApiClient({
				baseUrl: 'http://itam.internal',
				storage: tokenStorage,
				fetchFn: mockFetch
			});

			const syncOutcome = await syncPendingOperations({
				apiClient,
				storage: queueStorage,
				userId: borrowerA.id,
				force: true
			});

			expect(evidenceUploadCalls).toBe(2);
			expect(syncOutcome.accepted).toBe(1);
			expect(syncOutcome.rejected).toBe(0);
			expect(syncOutcome.conflicts).toBe(0);

			const syncedEntry = await queueStorage.getById(queued.clientOpId);
			expect(syncedEntry?.syncState).toBe('ACCEPTED');
			expect(syncedEntry?.pendingEvidences?.every((ev) => ev.imageBase64 === '')).toBe(true);

			const createdLoan = await prisma.loan.findUniqueOrThrow({
				where: { clientOpId: queued.clientOpId },
				include: { items: true }
			});
			expect(createdLoan.status).toBe('ACTIVE');
			expect(createdLoan.items).toHaveLength(2);
			expect(createdLoan.items[0].checkoutEvidenceId).toBeTruthy();
			expect(createdLoan.items[1].checkoutEvidenceId).toBeTruthy();
			expect(createdLoan.items[0].checkoutEvidenceId).not.toBe(
				createdLoan.items[1].checkoutEvidenceId
			);

			// Verifikasi kepatuhan SPA Capacitor (/m/cart tanpa +page.server.ts dan bebas direct fetch)
			const cartPagePath = resolve(process.cwd(), 'src/routes/m/cart/+page.svelte');
			const cartServerPagePath = resolve(process.cwd(), 'src/routes/m/cart/+page.server.ts');
			expect(existsSync(cartPagePath)).toBe(true);
			expect(existsSync(cartServerPagePath)).toBe(false);
			const cartPageSrc = readFileSync(cartPagePath, 'utf8');
			expect(cartPageSrc).not.toMatch(/(?<![.\w])fetch\s*\(/);
		});
	});

	describe('4. Pembatalan Peminjaman Sebelum Disetujui (POST /api/v1/loans/{id}/cancel)', () => {
		it('mengizinkan pemilik atau ADMIN membatalkan PENDING_APPROVAL (membebaskan barang & indeks aktif + AuditLog), menolak non-pemilik (403), dan menolak pinjaman ACTIVE (422)', async () => {
			const { asset } = await createAsset(adminActor, {
				name: 'Kamera Mirrorless Uji Cancel',
				categoryId: approvalCategoryId,
				homeLocationId: locationId
			});
			const checkoutEv = await mintEvidence(borrowerA.id, 'CHECKOUT');
			const { loan } = await createLoan(borrowerA, {
				purpose: 'Dokumentasi Acara',
				expectedReturnAt: new Date(Date.now() + 86400_000).toISOString(),
				items: [{ assetId: asset.id, checkoutEvidenceId: checkoutEv.id }]
			});
			expect(loan.status).toBe('PENDING_APPROVAL');

			const callCancelEndpoint = async (
				actor: PolicyUser,
				loanId: string,
				body?: Record<string, unknown>
			) => {
				const req = new Request(`http://itam.internal/api/v1/loans/${loanId}/cancel`, {
					method: 'POST',
					headers: body ? { 'content-type': 'application/json' } : {},
					body: body ? JSON.stringify(body) : undefined
				});
				return cancelLoanPostHandler({
					url: new URL(req.url),
					request: req,
					params: { id: loanId },
					locals: {
						requestId: `req-cancel-${randomUUID()}`,
						user: {
							id: actor.id,
							name: 'Actor Cancel',
							email: `${actor.id}@itam.local`,
							role: actor.role,
							isActive: actor.isActive !== false
						},
						sessionId: null
					},
					getClientAddress: () => '127.0.0.1'
				} as never);
			};

			// 1. Peminjam lain (borrowerB) dan Petugas yang bukan pemilik ditolak 403 FORBIDDEN
			const resForbiddenBorrower = await callCancelEndpoint(borrowerB, loan.id);
			expect(resForbiddenBorrower.status).toBe(403);

			const resForbiddenOfficer = await callCancelEndpoint(officerActor, loan.id);
			expect(resForbiddenOfficer.status).toBe(403);

			// 2. Pemilik pinjaman (borrowerA) membatalkan -> 200 CANCELLED, Asset kembali AVAILABLE, LoanItem.returnedAt terisi
			const resOwnerCancel = await callCancelEndpoint(borrowerA, loan.id, {
				reason: 'Acara ditunda ke minggu depan'
			});
			expect(resOwnerCancel.status).toBe(200);
			const ownerCancelJson = await resOwnerCancel.json();
			expect(ownerCancelJson.loan.status).toBe('CANCELLED');
			expect(ownerCancelJson.loan.completedAt).toBeTruthy();

			const refreshedAsset = await prisma.asset.findUniqueOrThrow({ where: { id: asset.id } });
			expect(refreshedAsset.status).toBe('AVAILABLE');

			const refreshedItems = await prisma.loanItem.findMany({ where: { loanId: loan.id } });
			expect(refreshedItems.every((it) => it.returnedAt !== null)).toBe(true);

			const cancelAudit = await prisma.auditLog.findFirst({
				where: { entityType: 'Loan', entityId: loan.id, action: 'LOAN_CANCELLED' }
			});
			expect(cancelAudit).not.toBeNull();

			const assetAudit = await prisma.auditLog.findFirst({
				where: {
					entityType: 'Asset',
					entityId: asset.id,
					action: 'ASSET_STATUS_CHANGED'
				},
				orderBy: { createdAt: 'desc' }
			});
			expect(assetAudit?.after).toMatchObject({
				status: 'AVAILABLE',
				loanId: loan.id,
				reason: 'LOAN_CANCELLED'
			});

			// 3. Barang yang baru dibatalkan langsung bebas dari one_active_loan_per_asset dan bisa dipinjam kembali, lalu ADMIN bisa membatalkan
			const checkoutEv2 = await mintEvidence(borrowerB.id, 'CHECKOUT');
			const { loan: loan2 } = await createLoan(borrowerB, {
				purpose: 'Dokumentasi Pengganti',
				expectedReturnAt: new Date(Date.now() + 86400_000).toISOString(),
				items: [{ assetId: asset.id, checkoutEvidenceId: checkoutEv2.id }]
			});
			expect(loan2.status).toBe('PENDING_APPROVAL');

			const resAdminCancel = await callCancelEndpoint(adminActor, loan2.id);
			expect(resAdminCancel.status).toBe(200);
			const adminCancelJson = await resAdminCancel.json();
			expect(adminCancelJson.loan.status).toBe('CANCELLED');

			// 4. Membatalkan pinjaman yang sudah ACTIVE (bukan PENDING_APPROVAL) wajib ditolak 422 INVALID_STATUS_TRANSITION
			const { asset: activeAsset } = await createAsset(adminActor, {
				name: 'Mouse Uji Cancel Active',
				categoryId: normalCategoryId,
				homeLocationId: locationId
			});
			const checkoutEv3 = await mintEvidence(borrowerA.id, 'CHECKOUT');
			const { loan: activeLoan } = await createLoan(borrowerA, {
				purpose: 'Kerja Harian',
				expectedReturnAt: new Date(Date.now() + 86400_000).toISOString(),
				items: [{ assetId: activeAsset.id, checkoutEvidenceId: checkoutEv3.id }]
			});
			expect(activeLoan.status).toBe('ACTIVE');

			const resCancelActive = await callCancelEndpoint(borrowerA, activeLoan.id);
			expect(resCancelActive.status).toBe(422);
			const cancelActiveJson = await resCancelActive.json();
			expect(cancelActiveJson.error.code).toBe('INVALID_STATUS_TRANSITION');
		});
	});
});
