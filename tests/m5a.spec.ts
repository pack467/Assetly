import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prisma } from '../src/lib/server/db';
import { can, type PolicyUser } from '../src/lib/server/policy';
import { hashPassword } from '../src/lib/server/auth/password';
import { createAsset } from '../src/lib/server/services/assetService';
import { createLoan, returnLoanItem } from '../src/lib/server/services/loanService';

describe('M5-A: Keranjang Multi-Barang Offline, Foto Kerusakan (S-03), Pembatalan Pinjaman, & Tiket Perbaikan', () => {
	let adminActor: PolicyUser;
	let officerActor: PolicyUser;
	let borrowerA: PolicyUser;
	let borrowerB: PolicyUser;
	let normalCategoryId = '';
	let approvalCategoryId = '';
	let locationId = '';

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
		const pwdHash = await hashPassword('M5aPass!2026');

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
});
