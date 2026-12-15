import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../src/lib/server/db';
import { toErrorResponse } from '../src/lib/shared/errors';
import { signAccessToken } from '../src/lib/server/auth/tokens';
import { createMobileApiClient } from '../src/lib/client/api';
import { createMemoryTokenStorage } from '../src/lib/client/tokenStorage';
import { createMemoryOfflineQueueStorage } from '../src/lib/client/offlineQueue';
import { enqueueOfflineOperation, syncPendingOperations } from '../src/lib/client/syncManager';
import {
	lockLoan,
	lockUsers,
	lockEvidences,
	trackAssetRowLockInTest
} from '../src/lib/server/locks';
import type { PolicyUser } from '../src/lib/server/policy';
import { uploadEvidence } from '../src/lib/server/services/evidenceService';
import { changeAssetSpecialStatus } from '../src/lib/server/services/assetService';
import {
	createLoan,
	returnLoanItem,
	approveLoan,
	rejectLoan,
	getDashboardSummary
} from '../src/lib/server/services/loanService';
import { updateUser } from '../src/lib/server/services/userService';
import * as handoverServiceModule from '../src/lib/server/services/handoverService';
import {
	createHandover,
	confirmHandover,
	listHandovers
} from '../src/lib/server/services/handoverService';
import {
	openShift,
	closeShift,
	getActiveOutstandingLoanItems
} from '../src/lib/server/services/shiftService';
import { processSyncBatch } from '../src/lib/server/services/syncService';
import { syncBatchRequestSchema } from '../src/lib/shared/schemas/sync';

const VALID_JPEG_BUFFER = Buffer.from([
	0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x48,
	0x00, 0x48, 0x00, 0x00, 0xff, 0xd9
]);

describe('Batch B: Integritas Data, Konkurensi (Advisory Locks L0-L5), & Indeks Database', () => {
	let testUserId = '';
	let testCategoryId = '';
	let testLocationId = '';
	let adminActor: PolicyUser;
	let officerActor: PolicyUser;
	let borrowerA: PolicyUser;
	let borrowerB: PolicyUser;

	async function mintEvidence(
		actor: PolicyUser,
		purpose: 'CHECKOUT' | 'RETURN' | 'HANDOVER' | 'DAMAGE'
	) {
		const res = await uploadEvidence(actor, {
			meta: {
				purpose,
				captureSource: 'CAMERA',
				takenAtDevice: new Date().toISOString(),
				gpsAvailable: true,
				latitude: -6.2,
				longitude: 106.8166,
				accuracyM: 8,
				isMockLocation: false,
				locationId: testLocationId
			},
			fileBuffer: VALID_JPEG_BUFFER
		});
		return res.evidence;
	}

	async function mintAsset(label: string) {
		return prisma.asset.create({
			data: {
				code: `AST-BB-${randomUUID().slice(0, 8).toUpperCase()}`,
				qrToken: `qr-bb-${randomUUID()}`,
				name: label,
				categoryId: testCategoryId,
				status: 'AVAILABLE'
			}
		});
	}

	beforeAll(async () => {
		await prisma.$connect();
		const suffix = randomUUID().slice(0, 8);
		const [uAdmin, user, uBorA, uBorB] = await Promise.all([
			prisma.user.create({
				data: {
					name: `Admin Batch B ${suffix}`,
					email: `admin-bb-${suffix}@itam.local`,
					passwordHash: 'hash',
					role: 'ADMIN',
					mfaSecret: 'JBSWY3DPEHPK3PXP',
					isActive: true
				}
			}),
			prisma.user.create({
				data: {
					name: `Penguji Batch B ${suffix}`,
					email: `batch-b-${suffix}@itam.local`,
					passwordHash: 'hash',
					role: 'OFFICER',
					isActive: true
				}
			}),
			prisma.user.create({
				data: {
					name: `Peminjam A Batch B ${suffix}`,
					email: `bora-bb-${suffix}@itam.local`,
					passwordHash: 'hash',
					role: 'BORROWER',
					isActive: true
				}
			}),
			prisma.user.create({
				data: {
					name: `Peminjam B Batch B ${suffix}`,
					email: `borb-bb-${suffix}@itam.local`,
					passwordHash: 'hash',
					role: 'BORROWER',
					isActive: true
				}
			})
		]);
		testUserId = user.id;
		adminActor = { id: uAdmin.id, role: 'ADMIN', isActive: true };
		officerActor = { id: user.id, role: 'OFFICER', isActive: true };
		borrowerA = { id: uBorA.id, role: 'BORROWER', isActive: true };
		borrowerB = { id: uBorB.id, role: 'BORROWER', isActive: true };

		const [cat, loc] = await Promise.all([
			prisma.category.create({
				data: {
					name: `Kategori Batch B ${suffix}`,
					requiresApproval: false
				}
			}),
			prisma.location.create({
				data: {
					name: `Lokasi Batch B ${suffix}`,
					latitude: -6.2,
					longitude: 106.8166,
					radiusM: 100,
					isActive: true
				}
			})
		]);
		testCategoryId = cat.id;
		testLocationId = loc.id;
	});

	afterAll(async () => {
		await prisma.$disconnect();
	});

	describe('1. Constraint Skema AuditLog (#12 DB) & Indeks Unik Parsial / Performa (#18 DB)', () => {
		it('mengatur FK AuditLog.actorId menjadi ON DELETE RESTRICT dan memblokir TRUNCATE pada AuditLog', async () => {
			const fkRows = await prisma.$queryRaw<Array<{ confdeltype: string }>>`
				SELECT confdeltype::text AS confdeltype
				FROM pg_constraint
				WHERE conname = 'AuditLog_actorId_fkey'
			`;
			expect(fkRows).toHaveLength(1);
			// 'r' = ON DELETE RESTRICT (sebelumnya 'n' = ON DELETE SET NULL yang konflik dengan trigger append-only)
			expect(fkRows[0].confdeltype).toBe('r');

			// Jalankan TRUNCATE di dalam transaksi yang selalu di-rollback agar aman bila sebelum migrasi belum terblokir
			await expect(
				prisma.$transaction(async (tx) => {
					await tx.$executeRawUnsafe('TRUNCATE TABLE "AuditLog"');
					throw new Error('ROLLBACK_GUARD_IF_NOT_BLOCKED');
				})
			).rejects.toThrowError(/AuditLog bersifat append-only/);
		});

		it('mendaftarkan seluruh partial unique index, expression index, dan B-tree index Batch B serta menolak duplikasi di level PostgreSQL', async () => {
			const expectedIndexes = [
				'loan_item_checkout_evidence_unique',
				'loan_item_return_evidence_unique',
				'handover_evidence_unique',
				'one_open_shift_per_user',
				'asset_serial_number_ci_unique',
				'audit_log_shift_evidence_idx',
				'Handover_giverId_idx',
				'Handover_receiverId_idx',
				'AuditLog_action_createdAt_idx',
				'AuditLog_actorId_createdAt_idx',
				'Asset_homeLocationId_idx',
				'Asset_nextMaintenanceAt_idx',
				'Session_userId_revokedAt_expiresAt_idx',
				'Session_expiresAt_idx'
			];

			const pgIndexes = await prisma.$queryRaw<Array<{ indexname: string }>>`
				SELECT indexname
				FROM pg_indexes
				WHERE schemaname = 'public'
			`;
			const existingNames = new Set(pgIndexes.map((r) => r.indexname));
			for (const idx of expectedIndexes) {
				expect(existingNames.has(idx), `Indeks ${idx} belum ada di PostgreSQL`).toBe(true);
			}

			// Uji constraint DB: nomor seri duplikat beda huruf besar/kecil ditolak PostgreSQL
			const sn = `SN-BATCHB-${randomUUID().slice(0, 8)}`;
			await prisma.asset.create({
				data: {
					code: `AST-SN1-${randomUUID().slice(0, 6).toUpperCase()}`,
					qrToken: `qr-${randomUUID()}`,
					name: 'Aset SN 1',
					categoryId: testCategoryId,
					serialNumber: sn.toUpperCase()
				}
			});

			await expect(
				prisma.asset.create({
					data: {
						code: `AST-SN2-${randomUUID().slice(0, 6).toUpperCase()}`,
						qrToken: `qr-${randomUUID()}`,
						name: 'Aset SN 2 Duplikat Case-Insensitive',
						categoryId: testCategoryId,
						serialNumber: `  ${sn.toLowerCase()}  `
					}
				})
			).rejects.toThrow();

			// Uji constraint DB: satu user tidak boleh memiliki dua Shift OPEN bersamaan
			const openShift1 = await prisma.shift.create({
				data: {
					userId: testUserId,
					status: 'OPEN',
					note: 'Shift Uji Constraint 1'
				}
			});
			try {
				await expect(
					prisma.shift.create({
						data: {
							userId: testUserId,
							status: 'OPEN',
							note: 'Shift Uji Constraint 2 Duplikat'
						}
					})
				).rejects.toThrow();
			} finally {
				await prisma.shift.update({
					where: { id: openShift1.id },
					data: { status: 'CLOSED', closedAt: new Date() }
				});
			}
		});
	});

	describe('2. Pemusatan Single-Use Evidence, Kunci lockEvidences, & Proteksi Penimpaan (#10)', () => {
		it('menolak pemakaian ulang Evidence dari SHIFT_FORCE_CLOSED_BY_ADMIN, menolak penimpaan Handover.evidenceId, dan menolak replay checkoutEvidenceId lama pada pinjaman COMPLETED', async () => {
			// Siapkan aset & pinjaman aktif untuk diuji
			const asset = await mintAsset('Laptop Uji Evidence #10');
			const evCheckout1 = await mintEvidence(borrowerA, 'CHECKOUT');
			const loan1 = await createLoan(borrowerA, {
				assetId: asset.id,
				evidenceId: evCheckout1.id,
				purpose: 'Uji Evidence #10',
				expectedReturnAt: new Date(Date.now() + 86400_000).toISOString(),
				clientOpId: `op-ev10-a-${randomUUID()}`
			});

			// A. Admin menutup darurat shift petugas dengan foto HANDOVER -> foto yang sama TIDAK BOLEH lolos di createHandover
			const openedShift = await openShift(officerActor, { note: 'Shift Uji Force Close' });
			try {
				const evForceShift = await mintEvidence(adminActor, 'HANDOVER');
				const allOut = await getActiveOutstandingLoanItems();
				await closeShift(adminActor, openedShift.shift.id, {
					emergencyCloseReason: 'Petugas sakit mendadak perlu tutup darurat',
					evidenceId: evForceShift.id,
					items: allOut.map((o) => ({
						loanItemId: o.loanItemId,
						reason: 'Masih dibawa peminjam aktif'
					}))
				});

				await expect(
					createHandover(adminActor, {
						loanId: loan1.loan.id,
						giverId: adminActor.id,
						receiverId: borrowerA.id,
						evidenceId: evForceShift.id
					})
				).rejects.toMatchObject({
					code: 'DUPLICATE_OPERATION',
					status: 409
				});
			} finally {
				await prisma.shift.updateMany({
					where: { id: openedShift.shift.id, status: 'OPEN' },
					data: { status: 'CLOSED', closedAt: new Date() }
				});
			}

			// B. Handover yang sudah dibuat dengan foto bukti pemberi (evHoGiver) TIDAK BOLEH ditimpa dengan foto baru oleh penerima saat confirmHandover
			const evHoGiver = await mintEvidence(borrowerA, 'HANDOVER');
			const ho = await createHandover(borrowerA, {
				loanId: loan1.loan.id,
				giverId: borrowerA.id,
				receiverId: borrowerB.id,
				evidenceId: evHoGiver.id,
				autoConfirmGiver: true
			});

			const evHoReceiver = await mintEvidence(borrowerB, 'HANDOVER');
			await expect(
				confirmHandover(borrowerB, ho.handover.id, { evidenceId: evHoReceiver.id })
			).rejects.toMatchObject({
				status: 409
			});

			// Kembalikan barang agar loan1 menjadi COMPLETED
			const evRet1 = await mintEvidence(borrowerA, 'RETURN');
			await returnLoanItem(borrowerA, loan1.loan.items[0].id, {
				returnCondition: 'NORMAL',
				evidenceId: evRet1.id
			});

			// C. Mengirim createLoan baru (clientOpId baru) pada aset yang sama dengan checkoutEvidenceId lama (evCheckout1) WAJIB ditolak DUPLICATE_OPERATION (bukan 200 idempotentReplay!)
			await expect(
				createLoan(borrowerA, {
					assetId: asset.id,
					evidenceId: evCheckout1.id,
					purpose: 'Coba Pakai Ulang Foto Pinjaman Lama',
					expectedReturnAt: new Date(Date.now() + 86400_000).toISOString(),
					clientOpId: `op-ev10-new-${randomUUID()}`
				})
			).rejects.toMatchObject({
				code: 'DUPLICATE_OPERATION',
				status: 409
			});
		});

		it('mencegah balapan paralel (Promise.all) pemakaian satu Evidence yang sama lintas createHandover dan closeShift lewat lockEvidences', async () => {
			const asset = await mintAsset('Proyektor Race Evidence #10');
			const evOut = await mintEvidence(officerActor, 'CHECKOUT');
			const loanRes = await createLoan(officerActor, {
				borrowerId: borrowerA.id,
				assetId: asset.id,
				evidenceId: evOut.id,
				purpose: 'Uji Race Evidence',
				expectedReturnAt: new Date(Date.now() + 86400_000).toISOString()
			});

			const shiftRes = await openShift(officerActor, { note: 'Shift Race Evidence' });
			try {
				const sharedHandoverEv = await mintEvidence(officerActor, 'HANDOVER');
				const allOut = await getActiveOutstandingLoanItems();

				// Jalankan createHandover dan closeShift secara paralel memakai sharedHandoverEv yang SAMA
				// (Tanpa lockEvidences, closeShift hanya menulis ke JSON AuditLog sehingga tidak tertangkap unique index Handover!)
				const raceResults = await Promise.allSettled([
					createHandover(officerActor, {
						loanId: loanRes.loan.id,
						giverId: officerActor.id,
						receiverId: borrowerA.id,
						evidenceId: sharedHandoverEv.id
					}),
					closeShift(officerActor, shiftRes.shift.id, {
						note: 'Tutup shift paralel',
						evidenceId: sharedHandoverEv.id,
						items: allOut.map((o) => ({
							loanItemId: o.loanItemId,
							reason: 'Masih dipakai peminjam'
						}))
					})
				]);

				const succeeded = raceResults.filter((r) => r.status === 'fulfilled');
				const failed = raceResults.filter(
					(r): r is PromiseRejectedResult => r.status === 'rejected'
				);

				expect(succeeded).toHaveLength(1);
				expect(failed).toHaveLength(1);
				expect(failed[0].reason).toMatchObject({
					code: 'DUPLICATE_OPERATION',
					status: 409
				});
			} finally {
				await prisma.shift.updateMany({
					where: { id: shiftRes.shift.id, status: 'OPEN' },
					data: { status: 'CLOSED', closedAt: new Date() }
				});
				const evRet = await mintEvidence(officerActor, 'RETURN');
				await returnLoanItem(officerActor, loanRes.loan.items[0].id, {
					returnCondition: 'NORMAL',
					evidenceId: evRet.id
				});
			}
		});
	});

	describe('3. Klaim Atomik & Konkurensi returnLoanItem vs Pengembalian Ganda & Status LOST (#4)', () => {
		it('menjamin hanya tepat satu returnLoanItem paralel (DAMAGED vs NORMAL) yang menang dan mencegah penimpaan status LOST oleh pengembalian paralel', async () => {
			// A. Balapan pengembalian ganda paralel: Petugas (DAMAGED) vs Peminjam (NORMAL)
			const asset1 = await mintAsset('Laptop Race Double Return #4');
			const evOut1 = await mintEvidence(borrowerA, 'CHECKOUT');
			const loan1 = await createLoan(borrowerA, {
				assetId: asset1.id,
				evidenceId: evOut1.id,
				purpose: 'Uji Race Double Return',
				expectedReturnAt: new Date(Date.now() + 86400_000).toISOString()
			});
			const item1Id = loan1.loan.items[0].id;

			const [evRetOfficer, evDmgOfficer, evRetBorrower] = await Promise.all([
				mintEvidence(officerActor, 'RETURN'),
				mintEvidence(officerActor, 'DAMAGE'),
				mintEvidence(borrowerA, 'RETURN')
			]);

			const doubleReturnResults = await Promise.allSettled([
				returnLoanItem(officerActor, item1Id, {
					returnCondition: 'DAMAGED',
					damageNote: 'Engsel layar patah saat dikembalikan',
					evidenceId: evRetOfficer.id,
					damageEvidenceId: evDmgOfficer.id
				}),
				returnLoanItem(borrowerA, item1Id, {
					returnCondition: 'NORMAL',
					evidenceId: evRetBorrower.id
				})
			]);

			const fulfilledA = doubleReturnResults.filter((r) => r.status === 'fulfilled');
			const rejectedA = doubleReturnResults.filter(
				(r): r is PromiseRejectedResult => r.status === 'rejected'
			);
			expect(fulfilledA).toHaveLength(1);
			expect(rejectedA).toHaveLength(1);
			expect(rejectedA[0].reason).toMatchObject({ code: 'INVALID_STATUS_TRANSITION' });

			const returnLogsCount = await prisma.auditLog.count({
				where: { entityType: 'LoanItem', entityId: item1Id, action: 'LOAN_ITEM_RETURNED' }
			});
			expect(returnLogsCount).toBe(1);

			// B. Balapan returnLoanItem (NORMAL) vs Admin changeAssetSpecialStatus (LOST)
			const asset2 = await mintAsset('Laptop Race Return vs LOST #4');
			const evOut2 = await mintEvidence(borrowerA, 'CHECKOUT');
			const loan2 = await createLoan(borrowerA, {
				assetId: asset2.id,
				evidenceId: evOut2.id,
				purpose: 'Uji Race Return vs LOST',
				expectedReturnAt: new Date(Date.now() + 86400_000).toISOString()
			});
			const item2Id = loan2.loan.items[0].id;
			const evRet2 = await mintEvidence(borrowerA, 'RETURN');

			const lostRaceResults = await Promise.allSettled([
				changeAssetSpecialStatus(adminActor, asset2.id, {
					status: 'LOST',
					note: 'Dilaporkan hilang oleh tim keamanan gedung'
				}),
				returnLoanItem(borrowerA, item2Id, {
					returnCondition: 'NORMAL',
					evidenceId: evRet2.id
				})
			]);

			const fulfilledB = lostRaceResults.filter((r) => r.status === 'fulfilled');
			const rejectedB = lostRaceResults.filter(
				(r): r is PromiseRejectedResult => r.status === 'rejected'
			);
			expect(fulfilledB).toHaveLength(1);
			expect(rejectedB).toHaveLength(1);
			expect(rejectedB[0].reason).toMatchObject({ code: 'INVALID_STATUS_TRANSITION' });

			const finalAsset2 = await prisma.asset.findUniqueOrThrow({ where: { id: asset2.id } });
			const finalItem2 = await prisma.loanItem.findUniqueOrThrow({ where: { id: item2Id } });
			// Bila Admin LOST menang, returnCondition adalah null dan status aset WAJIB tetap LOST (tidak boleh tertimpa AVAILABLE!)
			if (finalItem2.returnCondition === null) {
				expect(finalAsset2.status).toBe('LOST');
			} else {
				expect(finalAsset2.status).toBe('AVAILABLE');
			}
		});
	});

	describe('4. Konkurensi lockLoan, Elijibilitas Penyerahan Awal, User Aktif, & Tanggal WIB pada handoverService (#3)', () => {
		it('menjamin konfirmasi paralel (Promise.all) dua handover pada pinjaman yang sama hanya memenangkan satu BA-* tanpa menimpa documentNo pemenang', async () => {
			const asset = await mintAsset('Laptop Race Dual Handover #3');
			const evOut = await mintEvidence(borrowerA, 'CHECKOUT');
			const loanRes = await createLoan(borrowerA, {
				assetId: asset.id,
				evidenceId: evOut.id,
				purpose: 'Uji Race Dual Handover',
				expectedReturnAt: new Date(Date.now() + 86400_000).toISOString()
			});
			const loanId = loanRes.loan.id;

			const [h1, h2] = await Promise.all([
				createHandover(borrowerA, {
					loanId,
					giverId: borrowerA.id,
					receiverId: borrowerB.id,
					autoConfirmGiver: true
				}),
				createHandover(borrowerA, {
					loanId,
					giverId: borrowerA.id,
					receiverId: officerActor.id,
					autoConfirmGiver: true
				})
			]);

			const confirmRace = await Promise.allSettled([
				confirmHandover(borrowerB, h1.handover.id, {}),
				confirmHandover(officerActor, h2.handover.id, {})
			]);

			const winners = confirmRace.filter((r) => r.status === 'fulfilled');
			const losers = confirmRace.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

			expect(winners).toHaveLength(1);
			expect(losers).toHaveLength(1);
			expect(losers[0].reason).toMatchObject({
				code: 'INVALID_STATUS_TRANSITION',
				status: 409
			});

			const [dbH1, dbH2, dbLoan] = await Promise.all([
				prisma.handover.findUniqueOrThrow({ where: { id: h1.handover.id } }),
				prisma.handover.findUniqueOrThrow({ where: { id: h2.handover.id } }),
				prisma.loan.findUniqueOrThrow({ where: { id: loanId } })
			]);

			const baDocs = [dbH1, dbH2].filter((h) => h.documentNo?.startsWith('BA-'));
			const supDocs = [dbH1, dbH2].filter((h) => h.documentNo?.startsWith('SUPERSEDED-'));
			expect(baDocs).toHaveLength(1);
			expect(supDocs).toHaveLength(1);
			expect(dbLoan.borrowerId).toBe(baDocs[0].receiverId);

			// Bersihkan pinjaman
			const evRet = await mintEvidence(officerActor, 'RETURN');
			await returnLoanItem(officerActor, loanRes.loan.items[0].id, {
				returnCondition: 'NORMAL',
				evidenceId: evRet.id
			});
		});

		it('memakai zona waktu Asia/Jakarta pada nomor BA-*, menolak penyerahan awal petugas berulang, dan menolak transfer ke penerima yang sudah dinonaktifkan', async () => {
			// A. Pukul 18:30 UTC = 01:30 WIB keesokan harinya -> tanggal BA wajib mengikuti WIB (20261210, bukan 20261209)
			const genFn = (
				handoverServiceModule as unknown as {
					generateHandoverDocumentNo?: (now?: Date) => string;
				}
			).generateHandoverDocumentNo;
			expect(typeof genFn).toBe('function');
			const wibMidnightDoc = genFn!(new Date('2026-12-09T18:30:00.000Z'));
			expect(wibMidnightDoc).toMatch(/^BA-20261210-[A-F0-9]{6}$/);

			// B. Penyerahan awal petugas ke borrower hanya boleh selesai 1 kali per pinjaman
			const asset = await mintAsset('Proyektor Edge Handover #3');
			const evOut = await mintEvidence(borrowerA, 'CHECKOUT');
			const loanRes = await createLoan(borrowerA, {
				assetId: asset.id,
				evidenceId: evOut.id,
				purpose: 'Uji Edge Handover #3',
				expectedReturnAt: new Date(Date.now() + 86400_000).toISOString()
			});
			const loanId = loanRes.loan.id;

			const initialHo = await createHandover(officerActor, {
				loanId,
				giverId: officerActor.id,
				receiverId: borrowerA.id,
				autoConfirmGiver: true
			});
			await confirmHandover(borrowerA, initialHo.handover.id, {});

			// Percobaan penyerahan awal kedua setelah BA-* terbit wajib ditolak 409
			await expect(
				createHandover(officerActor, {
					loanId,
					giverId: officerActor.id,
					receiverId: borrowerA.id,
					autoConfirmGiver: true
				})
			).rejects.toMatchObject({
				code: 'INVALID_STATUS_TRANSITION',
				status: 409
			});

			// C. Jika penerima dinonaktifkan sebelum konfirmasi kedua selesai, transfer pemegang wajib ditolak
			const tempReceiver = await prisma.user.create({
				data: {
					name: 'Penerima Sementara Nonaktif',
					email: `temp-rec-${randomUUID().slice(0, 8)}@itam.local`,
					passwordHash: 'hash',
					role: 'BORROWER',
					isActive: true
				}
			});
			const tempActor: PolicyUser = {
				id: tempReceiver.id,
				role: 'BORROWER',
				isActive: true
			};

			const hoDeact = await createHandover(borrowerA, {
				loanId,
				giverId: borrowerA.id,
				receiverId: tempReceiver.id,
				autoConfirmGiver: false
			});
			// Penerima konfirmasi lebih dulu saat masih aktif
			await confirmHandover(tempActor, hoDeact.handover.id, {});

			// Admin menonaktifkan penerima sebelum pemberi menekan konfirmasi
			await prisma.user.update({
				where: { id: tempReceiver.id },
				data: { isActive: false }
			});

			await expect(confirmHandover(borrowerA, hoDeact.handover.id, {})).rejects.toMatchObject({
				code: 'INVALID_STATUS_TRANSITION',
				status: 409
			});

			const unchangedLoan = await prisma.loan.findUniqueOrThrow({ where: { id: loanId } });
			expect(unchangedLoan.borrowerId).toBe(borrowerA.id);

			const evRet = await mintEvidence(borrowerA, 'RETURN');
			await returnLoanItem(borrowerA, loanRes.loan.items[0].id, {
				returnCondition: 'NORMAL',
				evidenceId: evRet.id
			});
		});
	});

	describe('5. Pembersihan Handover Menggantung Saat Pinjaman Selesai/Ditolak (#14)', () => {
		it('otomatis menandai SUPERSEDED-* pada handover belum selesai saat Loan COMPLETED (returnLoanItem & LOST) serta mengecualikan pinjaman non-ACTIVE dari dashboard, listHandovers, dan isOverdueConfirmation', async () => {
			// Kasus 1: Pengembalian normal menyelesaikan Loan -> handover menggantung wajib otomatis SUPERSEDED-*
			const asset1 = await mintAsset('Laptop Zombie Handover Return #14');
			const evOut1 = await mintEvidence(borrowerA, 'CHECKOUT');
			const loan1 = await createLoan(borrowerA, {
				assetId: asset1.id,
				evidenceId: evOut1.id,
				purpose: 'Uji Zombie Handover Return #14',
				expectedReturnAt: new Date(Date.now() + 86400_000).toISOString()
			});

			const pendingHo1 = await createHandover(borrowerA, {
				loanId: loan1.loan.id,
				giverId: borrowerA.id,
				receiverId: borrowerB.id,
				autoConfirmGiver: true
			});

			const evRet1 = await mintEvidence(borrowerA, 'RETURN');
			await returnLoanItem(borrowerA, loan1.loan.items[0].id, {
				returnCondition: 'NORMAL',
				evidenceId: evRet1.id
			});

			const dbHo1 = await prisma.handover.findUniqueOrThrow({
				where: { id: pendingHo1.handover.id }
			});
			expect(dbHo1.documentNo).toMatch(/^SUPERSEDED-/);

			const auditHo1 = await prisma.auditLog.findFirst({
				where: {
					action: 'HANDOVER_SUPERSEDED',
					entityType: 'Handover',
					entityId: pendingHo1.handover.id
				}
			});
			expect(auditHo1).not.toBeNull();

			// Kasus 2: Penetapan LOST oleh Admin menyelesaikan Loan -> handover menggantung wajib otomatis SUPERSEDED-*
			const asset2 = await mintAsset('Tablet Zombie Handover LOST #14');
			const evOut2 = await mintEvidence(borrowerA, 'CHECKOUT');
			const loan2 = await createLoan(borrowerA, {
				assetId: asset2.id,
				evidenceId: evOut2.id,
				purpose: 'Uji Zombie Handover LOST #14',
				expectedReturnAt: new Date(Date.now() + 86400_000).toISOString()
			});

			const pendingHo2 = await createHandover(borrowerA, {
				loanId: loan2.loan.id,
				giverId: borrowerA.id,
				receiverId: borrowerB.id,
				autoConfirmGiver: true
			});

			await changeAssetSpecialStatus(adminActor, asset2.id, {
				status: 'LOST',
				note: 'Hilang saat handover belum selesai #14'
			});

			const dbHo2 = await prisma.handover.findUniqueOrThrow({
				where: { id: pendingHo2.handover.id }
			});
			expect(dbHo2.documentNo).toMatch(/^SUPERSEDED-/);

			// Kasus 3: Bahkan jika terdapat data historis lama dengan documentNo: null & usia > 24 jam pada Loan COMPLETED,
			// dashboard unconfirmedHandoversCount, listHandovers(unconfirmedOnly: true), dan isOverdueConfirmation wajib bersih
			const legacyHo = await prisma.handover.create({
				data: {
					loanId: loan1.loan.id,
					giverId: borrowerA.id,
					receiverId: borrowerB.id,
					giverConfirmedAt: new Date(Date.now() - 48 * 3600_000),
					receiverConfirmedAt: null,
					documentNo: null,
					createdAt: new Date(Date.now() - 48 * 3600_000)
				}
			});

			try {
				const summary = await getDashboardSummary(adminActor);
				const unconfirmedList = await listHandovers(adminActor, {
					unconfirmedOnly: true,
					pageSize: 100
				});
				expect(unconfirmedList.items.some((h) => h.id === legacyHo.id)).toBe(false);

				// Hitung hanya handover pada pinjaman ACTIVE
				const expectedActiveUnconfirmed = await prisma.handover.count({
					where: {
						documentNo: null,
						loan: { status: 'ACTIVE' },
						OR: [{ giverConfirmedAt: null }, { receiverConfirmedAt: null }]
					}
				});
				expect(summary.loans.unconfirmedHandoversCount).toBe(expectedActiveUnconfirmed);

				const allForLoan1 = await listHandovers(adminActor, { loanId: loan1.loan.id });
				const detailLegacy = allForLoan1.items.find((h) => h.id === legacyHo.id);
				expect(detailLegacy).toBeDefined();
				expect(detailLegacy?.isOverdueConfirmation).toBe(false);
			} finally {
				await prisma.handover.delete({ where: { id: legacyHo.id } });
			}
		});
	});

	describe('6. Proteksi LOAN_RETURN Offline via assetId terhadap Pinjaman Baru Peminjam Lain (#5)', () => {
		it('menolak (CONFLICT INVALID_STATUS_TRANSITION) LOAN_RETURN offline petugas via assetId yang dibuat sebelum pinjaman aktif baru milik peminjam lain', async () => {
			const asset = await mintAsset('Kamera Offline Return Race #5');
			const evOutA = await mintEvidence(borrowerA, 'CHECKOUT');

			// T0: Borrower A meminjam barang
			const loanA = await createLoan(borrowerA, {
				assetId: asset.id,
				evidenceId: evOutA.id,
				purpose: 'Pinjaman Awal Borrower A #5',
				expectedReturnAt: new Date(Date.now() + 86400_000).toISOString()
			});

			// T1: Petugas mencatat pengembalian offline di HP hanya berbekal assetId (scan QR barang)
			const evOfficerOffline = await mintEvidence(officerActor, 'RETURN');
			const t1ClientCreatedAt = new Date().toISOString();

			await new Promise((r) => setTimeout(r, 25));

			// T2: Borrower A ternyata sudah mengembalikan barang secara online lebih dulu
			const evRetOnlineA = await mintEvidence(borrowerA, 'RETURN');
			await returnLoanItem(borrowerA, loanA.loan.items[0].id, {
				returnCondition: 'NORMAL',
				evidenceId: evRetOnlineA.id
			});

			await new Promise((r) => setTimeout(r, 25));

			// T3: Borrower B meminjam barang yang sama (Loan B baru, createdAt > T1)
			const evOutB = await mintEvidence(borrowerB, 'CHECKOUT');
			const loanB = await createLoan(borrowerB, {
				assetId: asset.id,
				evidenceId: evOutB.id,
				purpose: 'Pinjaman Baru Borrower B #5',
				expectedReturnAt: new Date(Date.now() + 86400_000).toISOString()
			});

			// T4: HP petugas mendapat sinyal dan mengirim antrean LOAN_RETURN dari T1
			const syncRes = await processSyncBatch(officerActor, {
				operations: [
					{
						clientOpId: `op-stale-ret-${randomUUID()}`,
						type: 'LOAN_RETURN',
						clientCreatedAt: t1ClientCreatedAt,
						payload: {
							assetId: asset.id,
							returnCondition: 'NORMAL',
							evidenceId: evOfficerOffline.id
						}
					}
				]
			});

			// Wajib CONFLICT, BUKAN menutup pinjaman aktif Borrower B!
			expect(syncRes.results[0].status).toBe('CONFLICT');
			expect(syncRes.results[0].code).toBe('INVALID_STATUS_TRANSITION');

			const freshLoanB = await prisma.loan.findUniqueOrThrow({
				where: { id: loanB.loan.id },
				include: { items: true }
			});
			expect(freshLoanB.status).toBe('ACTIVE');
			expect(freshLoanB.items[0].returnedAt).toBeNull();

			const freshAsset = await prisma.asset.findUniqueOrThrow({ where: { id: asset.id } });
			expect(freshAsset.status).toBe('BORROWED');

			// Juga menolak bila payload menyertakan borrowerId yang tidak cocok dengan peminjam aktif saat ini
			const evOfficerMismatch = await mintEvidence(officerActor, 'RETURN');
			const syncMismatchBorrower = await processSyncBatch(officerActor, {
				operations: [
					{
						clientOpId: `op-mismatch-borrower-${randomUUID()}`,
						type: 'LOAN_RETURN',
						clientCreatedAt: new Date(Date.now() + 5000).toISOString(),
						payload: {
							assetId: asset.id,
							borrowerId: borrowerA.id,
							returnCondition: 'NORMAL',
							evidenceId: evOfficerMismatch.id
						}
					}
				]
			});
			expect(syncMismatchBorrower.results[0].status).toBe('CONFLICT');
			expect(syncMismatchBorrower.results[0].code).toBe('INVALID_STATUS_TRANSITION');

			// Bersihkan Loan B
			const evRetB = await mintEvidence(borrowerB, 'RETURN');
			await returnLoanItem(borrowerB, loanB.loan.items[0].id, {
				returnCondition: 'NORMAL',
				evidenceId: evRetB.id
			});
		});
	});

	describe('7. Pengurutan Kunci Multi-Barang assetId ASC Mencegah Deadlock 40P01 (#12)', () => {
		it('mencegah deadlock PostgreSQL 40P01 saat beberapa peminjaman keranjang multi-barang mengunci barang dengan urutan terbalik secara paralel', async () => {
			for (let round = 0; round < 3; round++) {
				const rawAssets = await Promise.all(
					Array.from({ length: 6 }, (_, idx) => mintAsset(`Keranjang Multi #12 R${round}-${idx}`))
				);
				const sortedAsc = [...rawAssets].sort((a, b) => a.id.localeCompare(b.id));
				const sortedDesc = [...sortedAsc].reverse();

				// 4 pekerja paralel (2 urutan ASC, 2 urutan DESC) masing-masing dengan 6 bukti foto unik
				const workerEvidences = await Promise.all([
					Promise.all(sortedAsc.map(() => mintEvidence(borrowerA, 'CHECKOUT'))),
					Promise.all(sortedDesc.map(() => mintEvidence(borrowerB, 'CHECKOUT'))),
					Promise.all(sortedAsc.map(() => mintEvidence(borrowerA, 'CHECKOUT'))),
					Promise.all(sortedDesc.map(() => mintEvidence(borrowerB, 'CHECKOUT')))
				]);

				const expectedReturnAt = new Date(Date.now() + 86400_000).toISOString();

				const outcomes = await Promise.allSettled([
					createLoan(borrowerA, {
						purpose: `Keranjang ASC-1 R${round}`,
						expectedReturnAt,
						items: sortedAsc.map((a, i) => ({
							assetId: a.id,
							checkoutEvidenceId: workerEvidences[0][i].id
						}))
					}),
					createLoan(borrowerB, {
						purpose: `Keranjang DESC-1 R${round}`,
						expectedReturnAt,
						items: sortedDesc.map((a, i) => ({
							assetId: a.id,
							checkoutEvidenceId: workerEvidences[1][i].id
						}))
					}),
					createLoan(borrowerA, {
						purpose: `Keranjang ASC-2 R${round}`,
						expectedReturnAt,
						items: sortedAsc.map((a, i) => ({
							assetId: a.id,
							checkoutEvidenceId: workerEvidences[2][i].id
						}))
					}),
					createLoan(borrowerB, {
						purpose: `Keranjang DESC-2 R${round}`,
						expectedReturnAt,
						items: sortedDesc.map((a, i) => ({
							assetId: a.id,
							checkoutEvidenceId: workerEvidences[3][i].id
						}))
					})
				]);

				const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
				const rejected = outcomes.filter(
					(o): o is PromiseRejectedResult => o.status === 'rejected'
				);

				// Tepat 1 pemenang dan 3 lainnya wajib gagal dengan AppError 409 bersih (BUKAN deadlock PostgreSQL 40P01 / error 500)
				expect(fulfilled).toHaveLength(1);
				expect(rejected).toHaveLength(3);
				for (const rej of rejected) {
					expect(rej.reason).toMatchObject({
						status: 409
					});
					expect(['ALREADY_BORROWED_CONFLICT', 'ASSET_NOT_AVAILABLE']).toContain(
						(rej.reason as { code?: string }).code
					);
				}

				const winningLoan = (
					fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof createLoan>>>
				).value.loan;
				const winnerActor = winningLoan.borrowerId === borrowerA.id ? borrowerA : borrowerB;
				for (const li of winningLoan.items) {
					const evRet = await mintEvidence(winnerActor, 'RETURN');
					await returnLoanItem(winnerActor, li.id, {
						returnCondition: 'NORMAL',
						evidenceId: evRet.id
					});
				}
			}
		});
	});

	describe('8. Validasi User Aktif di Dalam Transaksi & Serialisasi TOCTOU createLoan / approveLoan / shiftService / userService (#13)', () => {
		it('menolak borrowerId tidak ada / nonaktif di createLoan & approveLoan, menolak kebocoran clientOpId lintas user, menolak responsibleUserId fiktif di closeShift (400 bukan 500 P2003), dan memblokir deaktivasi petugas bershift OPEN', async () => {
			const asset = await mintAsset('Laptop Validasi User #13');
			const expectedReturnAt = new Date(Date.now() + 86400_000).toISOString();

			// 1a. createLoan dengan UUID borrowerId yang tidak ada -> wajib 400 VALIDATION_ERROR (bukan 500 P2003)
			const evMissingBorrower = await mintEvidence(officerActor, 'CHECKOUT');
			await expect(
				createLoan(officerActor, {
					borrowerId: randomUUID(),
					assetId: asset.id,
					evidenceId: evMissingBorrower.id,
					purpose: 'Borrower Tidak Ada #13',
					expectedReturnAt
				})
			).rejects.toMatchObject({
				code: 'VALIDATION_ERROR',
				status: 400
			});

			// 1b. createLoan atas nama user yang ada tetapi sudah nonaktif -> wajib 409 INVALID_STATUS_TRANSITION
			// agar saat terjadi pada antrean offline petugas tercatat sebagai SyncStatus.CONFLICT (dapat ditindak Admin), bukan REJECTED diam-diam
			const inactiveUser = await prisma.user.create({
				data: {
					name: 'Peminjam Nonaktif #13',
					email: `inactive-b13-${randomUUID().slice(0, 8)}@itam.local`,
					passwordHash: 'hash',
					role: 'BORROWER',
					isActive: false
				}
			});
			const evInactiveBorrower = await mintEvidence(officerActor, 'CHECKOUT');
			await expect(
				createLoan(officerActor, {
					borrowerId: inactiveUser.id,
					assetId: asset.id,
					evidenceId: evInactiveBorrower.id,
					purpose: 'Borrower Nonaktif #13',
					expectedReturnAt
				})
			).rejects.toMatchObject({
				code: 'INVALID_STATUS_TRANSITION',
				status: 409
			});

			const evInactiveSync = await mintEvidence(officerActor, 'CHECKOUT');
			const syncInactiveBorrower = await processSyncBatch(officerActor, {
				operations: [
					{
						clientOpId: `op-inactive-bor-${randomUUID()}`,
						type: 'LOAN_CREATE',
						clientCreatedAt: new Date().toISOString(),
						payload: {
							borrowerId: inactiveUser.id,
							assetId: asset.id,
							evidenceId: evInactiveSync.id,
							purpose: 'Pinjam Offline ke Borrower yang Baru Dinonaktifkan',
							expectedReturnAt
						}
					}
				]
			});
			expect(syncInactiveBorrower.results[0].status).toBe('CONFLICT');
			expect(syncInactiveBorrower.results[0].code).toBe('INVALID_STATUS_TRANSITION');

			// 2. approveLoan saat peminjam dinonaktifkan setelah mengajukan PENDING_APPROVAL -> wajib 409 INVALID_STATUS_TRANSITION
			const approvalCat = await prisma.category.create({
				data: {
					name: `Kategori Approval #13 ${randomUUID().slice(0, 6)}`,
					requiresApproval: true
				}
			});
			const approvalAsset = await prisma.asset.create({
				data: {
					code: `AST-AP13-${randomUUID().slice(0, 8).toUpperCase()}`,
					qrToken: `qr-ap13-${randomUUID()}`,
					name: 'Kamera Butuh Approval #13',
					categoryId: approvalCat.id,
					homeLocationId: testLocationId,
					status: 'AVAILABLE'
				}
			});
			const pendingBorrowerDb = await prisma.user.create({
				data: {
					name: 'Peminjam Pending Lalu Nonaktif #13',
					email: `pend-b13-${randomUUID().slice(0, 8)}@itam.local`,
					passwordHash: 'hash',
					role: 'BORROWER',
					isActive: true
				}
			});
			const pendingBorrowerActor: PolicyUser = {
				id: pendingBorrowerDb.id,
				role: 'BORROWER',
				isActive: true
			};
			const evPending = await mintEvidence(pendingBorrowerActor, 'CHECKOUT');
			const pendingLoanRes = await createLoan(pendingBorrowerActor, {
				assetId: approvalAsset.id,
				evidenceId: evPending.id,
				purpose: 'Uji Approve Nonaktif #13',
				expectedReturnAt
			});
			expect(pendingLoanRes.loan.status).toBe('PENDING_APPROVAL');

			// Nonaktifkan di DB (simulasi atau bypass) lalu coba approveLoan
			await prisma.user.update({
				where: { id: pendingBorrowerDb.id },
				data: { isActive: false }
			});

			await expect(approveLoan(adminActor, pendingLoanRes.loan.id)).rejects.toMatchObject({
				code: 'INVALID_STATUS_TRANSITION',
				status: 409
			});
			// Tolak pinjaman agar barang kembali bebas
			await rejectLoan(adminActor, pendingLoanRes.loan.id, 'Akun peminjam sudah nonaktif');

			// 3. Balapan clientOpId yang sama dari 2 user berbeda secara paralel -> tidak boleh membocorkan Loan pemenang ke user kedua
			const sharedClientOpId = `collide-op13-${randomUUID()}`;
			const [assetOpA, assetOpB] = await Promise.all([
				mintAsset('Barang Collide OpA #13'),
				mintAsset('Barang Collide OpB #13')
			]);
			const [evOpA, evOpB] = await Promise.all([
				mintEvidence(borrowerA, 'CHECKOUT'),
				mintEvidence(borrowerB, 'CHECKOUT')
			]);

			const opOutcomes = await Promise.allSettled([
				createLoan(borrowerA, {
					assetId: assetOpA.id,
					evidenceId: evOpA.id,
					purpose: 'Collide ClientOp User A',
					expectedReturnAt,
					clientOpId: sharedClientOpId
				}),
				createLoan(borrowerB, {
					assetId: assetOpB.id,
					evidenceId: evOpB.id,
					purpose: 'Collide ClientOp User B',
					expectedReturnAt,
					clientOpId: sharedClientOpId
				})
			]);

			const opFulfilled = opOutcomes.filter((o) => o.status === 'fulfilled');
			const opRejected = opOutcomes.filter(
				(o): o is PromiseRejectedResult => o.status === 'rejected'
			);
			expect(opFulfilled).toHaveLength(1);
			expect(opRejected).toHaveLength(1);
			expect(opRejected[0].reason).toMatchObject({
				code: 'DUPLICATE_OPERATION',
				status: 409
			});

			const wonOpLoan = (
				opFulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof createLoan>>>
			).value.loan;
			const wonOpActor = wonOpLoan.borrowerId === borrowerA.id ? borrowerA : borrowerB;

			// 4. closeShift dengan responsibleUserId fiktif (selagi wonOpLoan aktif) -> wajib 400 VALIDATION_ERROR (bukan 500 P2003)
			// dan updateUser menonaktifkan petugas saat masih punya shift OPEN -> wajib 409 INVALID_STATUS_TRANSITION
			const shiftOfficerDb = await prisma.user.create({
				data: {
					name: 'Petugas Shift #13',
					email: `off-s13-${randomUUID().slice(0, 8)}@itam.local`,
					passwordHash: 'hash',
					role: 'OFFICER',
					isActive: true
				}
			});
			const shiftOfficerActor: PolicyUser = {
				id: shiftOfficerDb.id,
				role: 'OFFICER',
				isActive: true
			};
			const openedShift = await openShift(shiftOfficerActor, { note: 'Shift Uji #13' });

			try {
				await expect(
					updateUser(adminActor, shiftOfficerDb.id, { isActive: false })
				).rejects.toMatchObject({
					code: 'INVALID_STATUS_TRANSITION',
					status: 409
				});

				const allOutstanding = await getActiveOutstandingLoanItems();
				const bogusItems = allOutstanding.map((item) => ({
					loanItemId: item.loanItemId,
					reason: 'Masih dipakai lembur #13',
					responsibleUserId:
						item.loanItemId === wonOpLoan.items[0].id ? randomUUID() : item.defaultResponsibleUserId
				}));

				await expect(
					closeShift(shiftOfficerActor, openedShift.shift.id, { items: bogusItems })
				).rejects.toMatchObject({
					code: 'VALIDATION_ERROR',
					status: 400
				});
			} finally {
				const validOutstanding = await getActiveOutstandingLoanItems();
				await closeShift(shiftOfficerActor, openedShift.shift.id, {
					items: validOutstanding.map((item) => ({
						loanItemId: item.loanItemId,
						reason: 'Penutupan bersih shift uji #13',
						responsibleUserId: item.defaultResponsibleUserId
					}))
				});
				const evRetOp = await mintEvidence(wonOpActor, 'RETURN');
				await returnLoanItem(wonOpActor, wonOpLoan.items[0].id, {
					returnCondition: 'NORMAL',
					evidenceId: evRetOp.id
				});
			}
		});

		it('mencegah TOCTOU paralel (Promise.allSettled) antara updateUser(isActive: false) dan createLoan sehingga user nonaktif tidak pernah memegang pinjaman ACTIVE', async () => {
			const expectedReturnAt = new Date(Date.now() + 86400_000).toISOString();

			for (let round = 0; round < 5; round++) {
				const raceUser = await prisma.user.create({
					data: {
						name: `Peminjam Race TOCTOU #13 R${round}`,
						email: `race13-${round}-${randomUUID().slice(0, 8)}@itam.local`,
						passwordHash: 'hash',
						role: 'BORROWER',
						isActive: true
					}
				});
				const raceAsset = await mintAsset(`Barang Race TOCTOU #13 R${round}`);
				const raceEv = await mintEvidence(officerActor, 'CHECKOUT');

				await Promise.allSettled([
					updateUser(adminActor, raceUser.id, { isActive: false }),
					createLoan(officerActor, {
						borrowerId: raceUser.id,
						assetId: raceAsset.id,
						evidenceId: raceEv.id,
						purpose: `Balapan Deaktivasi vs Pinjam R${round}`,
						expectedReturnAt
					})
				]);

				const finalUser = await prisma.user.findUniqueOrThrow({ where: { id: raceUser.id } });
				const activeLoansForRaceUser = await prisma.loan.findMany({
					where: {
						borrowerId: raceUser.id,
						status: { in: ['ACTIVE', 'PENDING_APPROVAL'] }
					},
					include: { items: true }
				});

				// Invarian BR-16 mutlak: TIDAK BOLEH terjadi user berakhir nonaktif sekaligus memegang pinjaman aktif!
				expect(finalUser.isActive === false && activeLoansForRaceUser.length > 0).toBe(false);

				for (const l of activeLoansForRaceUser) {
					for (const li of l.items) {
						const evRet = await mintEvidence(officerActor, 'RETURN');
						await returnLoanItem(officerActor, li.id, {
							returnCondition: 'NORMAL',
							evidenceId: evRet.id
						});
					}
				}
			}
		});
	});

	describe('9. Guard Hierarki Urutan Lock L0->L5 saat NODE_ENV=test (#12 Verifikasi)', () => {
		it('melempar error segera bila transaksi mencoba mengambil lock level lebih rendah setelah level lebih tinggi atau kunci L5 tidak berurutan ASC', async () => {
			await expect(
				prisma.$transaction(async (tx) => {
					await lockLoan(tx, '00000000-0000-0000-0000-000000000002');
					await lockUsers(tx, ['00000000-0000-0000-0000-000000000001']);
				})
			).rejects.toThrow(/Pelanggaran urutan lock L0->L5/);

			await expect(
				prisma.$transaction(async (tx) => {
					trackAssetRowLockInTest(tx, '00000000-0000-0000-0000-000000000005');
					await lockEvidences(tx, ['00000000-0000-0000-0000-000000000004']);
				})
			).rejects.toThrow(/Pelanggaran urutan lock L0->L5/);

			await expect(
				prisma.$transaction(async (tx) => {
					trackAssetRowLockInTest(tx, '00000000-0000-0000-0000-00000000000b');
					trackAssetRowLockInTest(tx, '00000000-0000-0000-0000-00000000000a');
				})
			).rejects.toThrow(/Pelanggaran urutan kunci ASC pada L5/);
		});
	});

	describe('10. Pemetaan Error Konkurensi (P2028, P2034, 40P01, 40001 -> 503 Retryable) & FK Restrict P2003 -> 409 (#12 Verifikasi)', () => {
		it('memetakan P2028, P2034, SQLSTATE 40P01 & 40001 ke 503 + Retry-After (diperlakukan sementara oleh syncManager) serta P2003 penghapusan User ber-AuditLog ke 409 bersih', async () => {
			const p2028 = new Prisma.PrismaClientKnownRequestError(
				'Transaction API error: Unable to start a transaction in the given time.',
				{ code: 'P2028', clientVersion: '6.19.3' }
			);
			const p2034 = new Prisma.PrismaClientKnownRequestError(
				'Transaction failed due to a write conflict or a deadlock. Please retry your transaction',
				{ code: 'P2034', clientVersion: '6.19.3' }
			);
			const pg40P01 = new Prisma.PrismaClientUnknownRequestError(
				'ConnectorError(PostgresError { code: "40P01", message: "deadlock detected" })',
				{ clientVersion: '6.19.3' }
			);
			const pg40001 = new Prisma.PrismaClientUnknownRequestError(
				'ConnectorError(PostgresError { code: "40001", message: "could not serialize access due to concurrent update" })',
				{ clientVersion: '6.19.3' }
			);

			for (const transientErr of [p2028, p2034, pg40P01, pg40001]) {
				const res = toErrorResponse(transientErr);
				expect(res.status).toBe(503);
				expect(res.headers.get('retry-after')).toBe('2');
			}

			// Verifikasi syncManager menganggap 503 dari toErrorResponse sebagai gangguan sementara (tetap PENDING + backoff)
			const validJwt = await signAccessToken({
				sub: borrowerA.id,
				sid: randomUUID(),
				role: 'BORROWER',
				email: 'ba@itam.local',
				name: 'Borrower A'
			});
			const tokenStorage = createMemoryTokenStorage({
				accessToken: validJwt,
				refreshToken: 'dummy-refresh-token'
			});
			const apiClient = createMobileApiClient({
				baseUrl: 'http://itam.internal',
				storage: tokenStorage,
				fetchFn: async () => toErrorResponse(p2034)
			});

			const storage = createMemoryOfflineQueueStorage();
			const queued = await enqueueOfflineOperation(
				{
					userId: borrowerA.id,
					type: 'SHIFT_OPEN',
					label: 'Buka Shift Uji Retry 503',
					payload: { note: 'Uji Retry 503 Konkurensi' }
				},
				storage
			);

			await syncPendingOperations({
				apiClient,
				storage,
				force: true
			});

			const afterTransient = await storage.getById(queued.clientOpId);
			expect(afterTransient?.syncState).toBe('PENDING');
			expect(afterTransient?.retryCount).toBe(1);
			expect(afterTransient?.nextRetryAt).not.toBeNull();

			// Verifikasi penghapusan User yang sudah punya AuditLog (ON DELETE RESTRICT -> P2003) menghasilkan 409 bersih
			const auditedUser = await prisma.user.create({
				data: {
					name: 'User Dengan AuditLog P2003',
					email: `p2003-${randomUUID().slice(0, 8)}@itam.local`,
					passwordHash: 'hash',
					role: 'BORROWER',
					isActive: false
				}
			});
			await prisma.auditLog.create({
				data: {
					actorId: auditedUser.id,
					action: 'TEST_RESTRICT_P2003',
					entityType: 'User',
					entityId: auditedUser.id
				}
			});

			let caughtDeleteErr: unknown = null;
			try {
				await prisma.user.delete({ where: { id: auditedUser.id } });
			} catch (err) {
				caughtDeleteErr = err;
			}
			expect(caughtDeleteErr).not.toBeNull();
			const restrictRes = toErrorResponse(caughtDeleteErr);
			expect(restrictRes.status).toBe(409);
			const restrictBody = await restrictRes.json();
			expect(JSON.stringify(restrictBody)).not.toContain('AuditLog_actorId_fkey');
		});
	});

	describe('11. Keunikan Deterministik Penanda SUPERSEDED-* per Handover (#3/#14 Verifikasi)', () => {
		it('menyematkan UUID handoverId penuh pada penanda SUPERSEDED-* sehingga bebas risiko benturan pada kolom unik documentNo', () => {
			const idA = 'deadbeef-1111-4000-8000-000000000001';
			const idB = 'deadbeef-2222-4000-8000-000000000002';
			const markerA = handoverServiceModule.generateSupersededMarker(idA);
			const markerB = handoverServiceModule.generateSupersededMarker(idB);

			expect(markerA).toBe(`SUPERSEDED-${idA}`);
			expect(markerB).toBe(`SUPERSEDED-${idB}`);
			expect(markerA).not.toBe(markerB);
		});
	});

	describe('12. Validasi, Toleransi Skew 60 Detik, & Penjepitan clientCreatedAt ke Waktu Server (#5 Verifikasi)', () => {
		it('menolak clientCreatedAt rusak atau di masa depan (> +60d) serta mencegah bypass #5 dengan memalsukan clientCreatedAt saat memakai bukti foto lama', async () => {
			// A. Skema menolak clientCreatedAt yang bukan tanggal valid (tidak diam-diam menjadi Date.now())
			const badDateParse = syncBatchRequestSchema.safeParse({
				operations: [
					{
						clientOpId: `op-bad-date-${randomUUID()}`,
						type: 'SHIFT_OPEN',
						clientCreatedAt: 'bukan-tanggal-iso-valid',
						payload: {}
					}
				]
			});
			expect(badDateParse.success).toBe(false);

			// B. Siapkan skenario #5: Pinjaman A selesai, lalu Pinjaman B aktif
			const asset = await mintAsset('Kamera Anti-Spoof clientCreatedAt #5');
			const evOutA = await mintEvidence(borrowerA, 'CHECKOUT');
			const loanA = await createLoan(borrowerA, {
				assetId: asset.id,
				evidenceId: evOutA.id,
				purpose: 'Pinjaman Awal Anti-Spoof #5',
				expectedReturnAt: new Date(Date.now() + 86400_000).toISOString()
			});

			// Foto pengembalian offline petugas diambil jauh di masa lalu (3 menit sebelum Pinjaman B dibuat)
			const staleTakenAt = new Date(Date.now() - 180_000).toISOString();
			const evStaleOfficer = await uploadEvidence(officerActor, {
				meta: {
					purpose: 'RETURN',
					captureSource: 'CAMERA',
					takenAtDevice: staleTakenAt,
					uploadedAtDevice: new Date().toISOString(),
					gpsAvailable: true,
					latitude: -6.2,
					longitude: 106.8166,
					accuracyM: 8,
					isMockLocation: false,
					locationId: testLocationId
				},
				fileBuffer: VALID_JPEG_BUFFER
			});

			const evRetOnlineA = await mintEvidence(borrowerA, 'RETURN');
			await returnLoanItem(borrowerA, loanA.loan.items[0].id, {
				returnCondition: 'NORMAL',
				evidenceId: evRetOnlineA.id
			});

			const evOutB = await mintEvidence(borrowerB, 'CHECKOUT');
			const loanB = await createLoan(borrowerB, {
				assetId: asset.id,
				evidenceId: evOutB.id,
				purpose: 'Pinjaman Baru Borrower B Anti-Spoof #5',
				expectedReturnAt: new Date(Date.now() + 86400_000).toISOString()
			});

			// C. Percobaan bypass 1: Klien memalsukan clientCreatedAt ke masa depan (+1 jam)
			const evFutureAttempt = await mintEvidence(officerActor, 'RETURN');
			const futureSpoofRes = await processSyncBatch(officerActor, {
				operations: [
					{
						clientOpId: `op-future-spoof-${randomUUID()}`,
						type: 'LOAN_RETURN',
						clientCreatedAt: new Date(Date.now() + 3600_000).toISOString(),
						payload: {
							assetId: asset.id,
							returnCondition: 'NORMAL',
							evidenceId: evFutureAttempt.id
						}
					}
				]
			});
			expect(futureSpoofRes.results[0].status).toBe('REJECTED');
			expect(futureSpoofRes.results[0].code).toBe('VALIDATION_ERROR');

			// D. Percobaan bypass 2: Klien memalsukan clientCreatedAt = sekarang (dalam batas skew), tetapi foto bukti diambil 3 menit sebelum Loan B lahir
			const nowSpoofWithOldPhoto = await processSyncBatch(officerActor, {
				operations: [
					{
						clientOpId: `op-now-spoof-old-ev-${randomUUID()}`,
						type: 'LOAN_RETURN',
						clientCreatedAt: new Date().toISOString(),
						payload: {
							assetId: asset.id,
							returnCondition: 'NORMAL',
							evidenceId: evStaleOfficer.evidence.id
						}
					}
				]
			});
			expect(nowSpoofWithOldPhoto.results[0].status).toBe('CONFLICT');
			expect(nowSpoofWithOldPhoto.results[0].code).toBe('INVALID_STATUS_TRANSITION');

			// Pinjaman B wajib tetap utuh ACTIVE & barang tetap BORROWED
			const freshLoanB = await prisma.loan.findUniqueOrThrow({
				where: { id: loanB.loan.id },
				include: { items: true }
			});
			expect(freshLoanB.status).toBe('ACTIVE');
			expect(freshLoanB.items[0].returnedAt).toBeNull();

			// Bersihkan Loan B
			const evCleanB = await mintEvidence(borrowerB, 'RETURN');
			await returnLoanItem(borrowerB, loanB.loan.items[0].id, {
				returnCondition: 'NORMAL',
				evidenceId: evCleanB.id
			});
		});
	});
});
