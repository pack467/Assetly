import { issueGatePass } from '$lib/server/services/rmaService';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { prisma } from '../src/lib/server/db';
import { can, type PolicyUser } from '../src/lib/server/policy';
import { hashPassword } from '../src/lib/server/auth/password';
import { loginUser } from '../src/lib/server/auth/service';
import { createAsset, getAssetScanInfo } from '../src/lib/server/services/assetService';
import { createLoan, returnLoanItem } from '../src/lib/server/services/loanService';
import { deletePrivateEvidenceFile } from '../src/lib/server/storage';
import { POST as evidencePostHandler } from '../src/routes/api/v1/evidence/+server';
import { POST as syncPostHandler } from '../src/routes/api/v1/sync/+server';
import { POST as cancelLoanPostHandler } from '../src/routes/api/v1/loans/[id]/cancel/+server';
import {
	GET as maintenanceListGetHandler,
	POST as maintenanceCreatePostHandler
} from '../src/routes/api/v1/maintenance-tickets/+server';
import { POST as maintenanceStartPostHandler } from '../src/routes/api/v1/maintenance-tickets/[id]/start/+server';
import { POST as maintenanceCompletePostHandler } from '../src/routes/api/v1/maintenance-tickets/[id]/complete/+server';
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

	describe('5. Tiket Perbaikan & Perawatan Berkala (MaintenanceTicket) + Info Scan IN_MAINTENANCE', () => {
		it('menegakkan otorisasi can(), aturan BR-22 (409 saat BORROWED), transisi AssetStatus Bagian 5.3, info scan Bagian 7.5, AuditLog, dan privasi DTO', async () => {
			const makeLocalsUser = (actor: PolicyUser) => ({
				id: actor.id,
				name: `User ${actor.role}`,
				email: `${actor.id}@itam.local`,
				role: actor.role,
				isActive: actor.isActive !== false
			});

			const callCreateTicket = async (actor: PolicyUser, body: Record<string, unknown>) => {
				const req = new Request('http://itam.internal/api/v1/maintenance-tickets', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(body)
				});
				return maintenanceCreatePostHandler({
					url: new URL(req.url),
					request: req,
					locals: {
						requestId: `req-mt-create-${randomUUID()}`,
						user: makeLocalsUser(actor),
						sessionId: null
					},
					getClientAddress: () => '127.0.0.1'
				} as never);
			};

			const callStartTicket = async (
				actor: PolicyUser,
				ticketId: string,
				body: Record<string, unknown>
			) => {
				const req = new Request(
					`http://itam.internal/api/v1/maintenance-tickets/${ticketId}/start`,
					{
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(body)
					}
				);
				return maintenanceStartPostHandler({
					url: new URL(req.url),
					request: req,
					params: { id: ticketId },
					locals: {
						requestId: `req-mt-start-${randomUUID()}`,
						user: makeLocalsUser(actor),
						sessionId: null
					},
					getClientAddress: () => '127.0.0.1'
				} as never);
			};

			const callCompleteTicket = async (
				actor: PolicyUser,
				ticketId: string,
				body: Record<string, unknown>
			) => {
				const req = new Request(
					`http://itam.internal/api/v1/maintenance-tickets/${ticketId}/complete`,
					{
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(body)
					}
				);
				return maintenanceCompletePostHandler({
					url: new URL(req.url),
					request: req,
					params: { id: ticketId },
					locals: {
						requestId: `req-mt-complete-${randomUUID()}`,
						user: makeLocalsUser(actor),
						sessionId: null
					},
					getClientAddress: () => '127.0.0.1'
				} as never);
			};

			const callListTickets = async (actor: PolicyUser, query = '') => {
				const req = new Request(`http://itam.internal/api/v1/maintenance-tickets${query}`, {
					method: 'GET'
				});
				return maintenanceListGetHandler({
					url: new URL(req.url),
					request: req,
					locals: {
						requestId: `req-mt-list-${randomUUID()}`,
						user: makeLocalsUser(actor),
						sessionId: null
					},
					getClientAddress: () => '127.0.0.1'
				} as never);
			};

			// Siapkan barang yang sedang BORROWED untuk uji BR-22
			const { asset: repairAsset } = await createAsset(adminActor, {
				name: 'Laptop Uji Perbaikan M5A',
				serialNumber: randomUUID(),
				categoryId: normalCategoryId,
				homeLocationId: locationId
			});
			const checkoutEv = await mintEvidence(borrowerA.id, 'CHECKOUT');
			const { loan } = await createLoan(borrowerA, {
				purpose: 'Presentasi Klien',
				expectedReturnAt: new Date(Date.now() + 86400_000).toISOString(),
				items: [{ assetId: repairAsset.id, checkoutEvidenceId: checkoutEv.id }]
			});
			const loanItemId = loan.items[0].id;

			// 1. BORROWER ditolak 403 saat membuka atau melihat daftar MaintenanceTicket
			const resBorrowerCreate = await callCreateTicket(borrowerA, {
				assetId: repairAsset.id,
				kind: 'REPAIR',
				problem: 'Engsel layar agak longgar'
			});
			expect(resBorrowerCreate.status).toBe(403);
			expect((await callListTickets(borrowerA)).status).toBe(403);

			// 2. OFFICER dapat membuka tiket saat barang masih BORROWED (tetap OPEN, tidak mengganggu pinjaman aktif - BR-22)
			const resOfficerCreate = await callCreateTicket(officerActor, {
				assetId: repairAsset.id,
				kind: 'REPAIR',
				priority: 1,
				problem: 'Engsel layar retak dan kipas berisik',
				sourceLoanItemId: loanItemId
			});
			expect(resOfficerCreate.status).toBe(201);
			const createdJson = await resOfficerCreate.json();
			const repairTicketId: string = createdJson.ticket.id;
			expect(createdJson.ticket.status).toBe('OPEN');

			// 3. Non-admin (OFFICER) ditolak 403 saat mencoba memulai (start) atau menyelesaikan (complete) tiket
			const resOfficerStart = await callStartTicket(officerActor, repairTicketId, {
				handler: 'INTERNAL'
			});
			expect(resOfficerStart.status).toBe(403);

			// 4. BR-22: ADMIN mencoba memulai pengerjaan saat barang masih BORROWED -> wajib ditolak 409
			const vendor = await prisma.vendor.create({
				data: { name: 'PT Servis Resmi Nusantara', code: 'M5A-' + repairTicketId }
			});
			const resStartWhileBorrowed = await callStartTicket(adminActor, repairTicketId, {
				handler: 'VENDOR',
				vendorId: vendor.id,
				claimType: 'PAID',
				rmaNumber: 'RMA-M5A'
			});
			expect(resStartWhileBorrowed.status).toBe(409);
			expect((await resStartWhileBorrowed.json()).error.code).toBe('INVALID_STATUS_TRANSITION');

			// 5. Barang dikembalikan dalam kondisi DAMAGED -> barulah ADMIN dapat memulai pengerjaan tiket (OPEN -> IN_PROGRESS, Asset -> IN_MAINTENANCE)
			const returnEv = await mintEvidence(borrowerA.id, 'RETURN');
			const damageEv = await mintEvidence(borrowerA.id, 'DAMAGE');
			await returnLoanItem(borrowerA, loanItemId, {
				returnCondition: 'DAMAGED',
				evidenceId: returnEv.id,
				damageEvidenceId: damageEv.id,
				damageNote: 'Engsel kiri retak saat ditutup'
			});

			// Menyelesaikan tiket yang masih OPEN sebelum di-start harus ditolak
			const resPrematureComplete = await callCompleteTicket(adminActor, repairTicketId, {
				outcome: 'REPAIRED',
				result: 'Belum dikerjakan'
			});
			expect(resPrematureComplete.status).toBe(422);

			// Handler VENDOR tanpa vendorId dan jenis klaim wajib ditolak 400 VALIDATION_ERROR
			const resVendorMissingName = await callStartTicket(adminActor, repairTicketId, {
				handler: 'VENDOR'
			});
			expect(resVendorMissingName.status).toBe(400);

			const expectedDoneIso = new Date(Date.now() + 3 * 86400_000).toISOString();
			const resStartOk = await callStartTicket(adminActor, repairTicketId, {
				handler: 'VENDOR',
				vendorId: vendor.id,
				claimType: 'PAID',
				rmaNumber: 'RMA-M5A',
				expectedDoneAt: expectedDoneIso
			});
			expect(resStartOk.status).toBe(200);
			const startedJson = await resStartOk.json();
			expect(startedJson.ticket.status).toBe('IN_PROGRESS');
			expect(startedJson.ticket.vendorName).toBe('PT Servis Resmi Nusantara');
			expect(startedJson.ticket.sentToVendorAt).toBeTruthy();

			const assetDuringMaint = await prisma.asset.findUniqueOrThrow({
				where: { id: repairAsset.id }
			});
			expect(assetDuringMaint.status).toBe('IN_MAINTENANCE');

			// 6. Bagian 7.5: Saat Asset.status === IN_MAINTENANCE, scan QR menampilkan activeMaintenance + expectedDoneAt, tanpa tombol BORROW
			const scanDuringMaint = await getAssetScanInfo(borrowerB, { code: repairAsset.code });
			expect(scanDuringMaint.allowedActions).toEqual([]);
			expect(scanDuringMaint.activeMaintenance).not.toHaveProperty('vendorName');
			expect(scanDuringMaint.activeMaintenance).not.toHaveProperty('problem');
			const staffScan = await getAssetScanInfo(officerActor, { code: repairAsset.code });
			expect(staffScan.activeMaintenance).toMatchObject({
				id: repairTicketId,
				kind: 'REPAIR',
				status: 'IN_PROGRESS',
				handler: 'VENDOR',
				vendorName: 'PT Servis Resmi Nusantara'
			});
			expect(scanDuringMaint.activeMaintenance?.expectedDoneAt).toBeTruthy();

			// 7. Uji privasi DTO pada GET /api/v1/maintenance-tickets saat dipanggil oleh OFFICER
			const resOfficerList = await callListTickets(officerActor, '?status=IN_PROGRESS');
			expect(resOfficerList.status).toBe(200);
			const officerListRaw = await resOfficerList.text();
			for (const forbidden of [
				'"qrToken"',
				'"qrSvg"',
				'"latitude"',
				'"longitude"',
				'"accuracyM"',
				'"distanceToLocationM"',
				'"isMockLocation"',
				'"riskLevel"',
				'"riskReasons"',
				'"clockSkewSec"',
				'"rawClockSkewSec"',
				'"offlineDelaySec"',
				'"imageKey"'
			]) {
				expect(officerListRaw).not.toContain(forbidden);
			}

			// 8. ADMIN menyelesaikan perbaikan dengan outcome = REPAIRED -> Asset kembali AVAILABLE, lastMaintenanceAt & nextMaintenanceAt diperbarui
			const trip = { carrierName: 'Budi', origin: 'Kantor', destination: 'Bengkel' };
			await issueGatePass(adminActor, repairTicketId, { ...trip, direction: 'OUT' });
			await issueGatePass(adminActor, repairTicketId, {
				...trip,
				direction: 'IN',
				origin: trip.destination,
				destination: trip.origin,
				returnedFromVendorAt: new Date().toISOString()
			});
			const resCompleteRepaired = await callCompleteTicket(adminActor, repairTicketId, {
				outcome: 'REPAIRED',
				cost: 475000,
				result: 'Penggantian engsel & pembersihan heatsink selesai, lulus uji beban'
			});
			expect(resCompleteRepaired.status).toBe(200);
			const completedJson = await resCompleteRepaired.json();
			expect(completedJson.ticket.status).toBe('DONE');
			expect(completedJson.ticket.outcome).toBe('REPAIRED');
			expect(Number(completedJson.ticket.cost)).toBe(475000);

			const assetAfterRepaired = await prisma.asset.findUniqueOrThrow({
				where: { id: repairAsset.id }
			});
			expect(assetAfterRepaired.status).toBe('AVAILABLE');
			expect(assetAfterRepaired.lastMaintenanceAt).not.toBeNull();
			expect(assetAfterRepaired.nextMaintenanceAt).not.toBeNull();

			// 9. Alur PERIODIC dari AVAILABLE -> IN_MAINTENANCE -> RETIRED (status akhir, tidak dapat masuk perbaikan lagi)
			const { asset: retireAsset } = await createAsset(adminActor, {
				name: 'UPS Lama Uji Afkir M5A',
				categoryId: normalCategoryId,
				homeLocationId: locationId
			});
			const resPeriodicCreate = await callCreateTicket(adminActor, {
				assetId: retireAsset.id,
				kind: 'PERIODIC',
				problem: 'Servis berkala & pengecekan sel baterai tahunan'
			});
			expect(resPeriodicCreate.status).toBe(201);
			const periodicId: string = (await resPeriodicCreate.json()).ticket.id;

			const resPeriodicStart = await callStartTicket(adminActor, periodicId, {
				handler: 'INTERNAL'
			});
			expect(resPeriodicStart.status).toBe(200);

			// Non-admin ditolak menyelesaikan tiket
			expect(
				(
					await callCompleteTicket(officerActor, periodicId, {
						outcome: 'RETIRED',
						result: 'Sel baterai membengkak'
					})
				).status
			).toBe(403);

			const resPeriodicRetire = await callCompleteTicket(adminActor, periodicId, {
				outcome: 'RETIRED',
				cost: 0,
				result: 'Sel baterai membengkak & mainboard korosi, tidak layak pakai'
			});
			expect(resPeriodicRetire.status).toBe(200);

			const retiredAssetDb = await prisma.asset.findUniqueOrThrow({
				where: { id: retireAsset.id }
			});
			expect(retiredAssetDb.status).toBe('RETIRED');

			// AuditLog tercatat lengkap untuk OPENED, STARTED, dan COMPLETED
			const mtAudits = await prisma.auditLog.findMany({
				where: { entityType: 'MaintenanceTicket', entityId: repairTicketId }
			});
			const mtActions = mtAudits.map((a) => a.action);
			expect(mtActions).toContain('MAINTENANCE_TICKET_OPENED');
			expect(mtActions).toContain('MAINTENANCE_TICKET_STARTED');
			expect(mtActions).toContain('MAINTENANCE_TICKET_COMPLETED');
		});
	});
});
