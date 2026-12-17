import { assertNoOpenClearance } from './clearanceGuard';
import { ordinaryAssetSelect } from '$lib/server/dto';
import { Prisma, type LoanStatus } from '@prisma/client';
import { prisma } from '$lib/server/db';
import { DEFAULT_TX_OPTIONS, runInTx, writeAuditLog, type DbTx } from '$lib/server/audit';
import { lockLoan, lockSyncOp, lockUsers, trackAssetRowLockInTest } from '$lib/server/locks';
import { assertCan, can, type PolicyUser } from '$lib/server/policy';
import { createEvidenceSignedUrl } from '$lib/server/storage';
import { isValidAssetStatusTransition } from '$lib/shared/enums';
import { AppError } from '$lib/shared/errors';
import {
	assertEvidenceNotUsed,
	validateAndAssertEvidenceUnused,
	validateEvidenceOwnershipAndPurpose,
	validateMultiPurposeEvidencesUnused
} from './evidenceService';
import { supersedePendingHandoversForLoan } from './handoverService';
import type { z } from 'zod';
import type { createLoanSchema, returnLoanItemSchema } from '$lib/shared/schemas/loan';

export { assertEvidenceNotUsed };

const LOAN_DETAIL_INCLUDE = {
	borrower: {
		select: { id: true, name: true, email: true, role: true }
	},
	createdBy: {
		select: { id: true, name: true, email: true, role: true }
	},
	approvedBy: {
		select: { id: true, name: true, email: true, role: true }
	},
	items: {
		include: {
			asset: { select: { ...ordinaryAssetSelect, category: true, homeLocation: true } },
			checkoutEvidence: {
				include: { location: true }
			},
			returnEvidence: {
				include: { location: true }
			},
			damageEvidence: {
				include: { location: true }
			},
			accessoryChecks: true
		}
	},
	handovers: true
} satisfies Prisma.LoanInclude;

export async function createLoan(
	actor: PolicyUser | null | undefined,
	input: z.infer<typeof createLoanSchema>,
	ip?: string,
	outerTx?: DbTx,
	options?: { referenceNow?: Date }
) {
	if (!actor || actor.isActive === false) {
		throw new AppError('UNAUTHENTICATED', 'Sesi login tidak valid.');
	}

	const db = outerTx ?? prisma;
	const borrowerId = input.borrowerId ?? actor.id;
	assertCan(actor, 'loan:create', { borrowerId });

	// BR-14: Idempotensi melalui clientOpId
	if (input.clientOpId) {
		const existingByOp = await db.loan.findUnique({
			where: { clientOpId: input.clientOpId },
			include: LOAN_DETAIL_INCLUDE
		});
		if (existingByOp) {
			if (existingByOp.borrowerId !== borrowerId && existingByOp.createdById !== actor.id) {
				throw new AppError(
					'DUPLICATE_OPERATION',
					'clientOpId sudah digunakan oleh operasi pengguna lain.'
				);
			}
			return {
				loan: existingByOp,
				idempotentReplay: true
			};
		}
	}

	const normalizedItems =
		input.items && input.items.length > 0
			? input.items
			: input.assetId
				? [{ assetId: input.assetId, checkoutEvidenceId: input.evidenceId }]
				: [];

	if (normalizedItems.length === 0) {
		throw new AppError('VALIDATION_ERROR', 'Minimal satu barang wajib dipilih untuk peminjaman.');
	}

	// Pastikan tidak ada duplikasi assetId dalam satu permintaan
	const uniqueAssetIds = new Set(normalizedItems.map((i) => i.assetId));
	if (uniqueAssetIds.size !== normalizedItems.length) {
		throw new AppError(
			'VALIDATION_ERROR',
			'Tidak boleh memasukkan barang yang sama lebih dari satu kali dalam satu peminjaman.'
		);
	}

	const expectedReturnAt = new Date(input.expectedReturnAt);
	if (Number.isNaN(expectedReturnAt.getTime())) {
		throw new AppError('VALIDATION_ERROR', 'Tanggal rencana pengembalian tidak valid.', {
			field: 'expectedReturnAt'
		});
	}

	// R-04: Tolak tanggal rencana pengembalian di masa lalu (dengan toleransi 60 detik; untuk sync offline dibandingkan terhadap clientCreatedAt)
	const referenceNow = options?.referenceNow ?? new Date();
	if (expectedReturnAt.getTime() <= referenceNow.getTime() - 60_000) {
		throw new AppError(
			'VALIDATION_ERROR',
			'Tanggal rencana pengembalian tidak boleh berada di masa lalu.',
			{ field: 'expectedReturnAt' }
		);
	}

	// Setiap item wajib punya bukti foto CHECKOUT tersendiri (satu Evidence hanya boleh dipakai sekali)
	const evidenceIdsList: string[] = [];
	for (const item of normalizedItems) {
		const evId = item.checkoutEvidenceId ?? input.evidenceId;
		if (!evId) {
			throw new AppError(
				'EVIDENCE_REQUIRED',
				'Foto bukti kondisi barang saat meminjam (evidenceId) wajib disertakan.'
			);
		}
		if (evidenceIdsList.includes(evId)) {
			throw new AppError(
				'DUPLICATE_OPERATION',
				'Satu foto bukti (Evidence) hanya boleh dipakai sekali dan tidak boleh dibagi untuk beberapa item.',
				{ evidenceId: evId }
			);
		}
		evidenceIdsList.push(evId);
	}

	const evidences = await db.evidence.findMany({
		where: { id: { in: evidenceIdsList } }
	});
	if (evidences.length !== evidenceIdsList.length) {
		throw new AppError('EVIDENCE_REQUIRED', 'Data foto bukti (Evidence) tidak ditemukan.');
	}

	// Pemulihan idempoten HANYA bila operasi peminjaman aktif/menunggu milik pengguna sendiri tanpa konflik clientOpId
	// sudah pernah berhasil sebelum SyncOperation sempat tercatat (mencegah pakai-ulang foto pinjaman lama yang sudah selesai)
	if (normalizedItems.length === 1) {
		const recoveredItem = await db.loanItem.findFirst({
			where: {
				assetId: normalizedItems[0].assetId,
				checkoutEvidenceId: evidenceIdsList[0],
				returnedAt: null,
				loan: {
					createdById: actor.id,
					status: { in: ['ACTIVE', 'PENDING_APPROVAL'] },
					...(input.clientOpId
						? { OR: [{ clientOpId: input.clientOpId }, { clientOpId: null }] }
						: { clientOpId: null })
				}
			},
			include: {
				loan: {
					include: LOAN_DETAIL_INCLUDE
				}
			}
		});
		if (recoveredItem) {
			return {
				loan: recoveredItem.loan,
				idempotentReplay: true
			};
		}
	}

	validateEvidenceOwnershipAndPurpose({
		evidences,
		actor,
		expectedPurpose: 'CHECKOUT',
		actionLabel: 'peminjaman'
	});

	try {
		const txResult = await runInTx(outerTx, async (tx) => {
			// 1. Kunci idempotensi clientOpId (L0) bila dipanggil langsung di luar transaksi /sync
			if (!outerTx && input.clientOpId) {
				await lockSyncOp(tx, input.clientOpId);
				const existingInTx = await tx.loan.findUnique({
					where: { clientOpId: input.clientOpId },
					include: LOAN_DETAIL_INCLUDE
				});
				if (existingInTx) {
					if (existingInTx.borrowerId !== borrowerId && existingInTx.createdById !== actor.id) {
						throw new AppError(
							'DUPLICATE_OPERATION',
							'clientOpId sudah digunakan oleh operasi pengguna lain.'
						);
					}
					return { loan: existingInTx, idempotentReplay: true };
				}
			}

			// 2. Kunci & validasi keberadaan serta status aktif pelaku dan peminjam di dalam transaksi (L2) (#13)
			await lockUsers(tx, [actor.id, borrowerId]);
			await assertNoOpenClearance(tx, borrowerId);
			const targetUserIds = Array.from(new Set([actor.id, borrowerId]));
			const freshUsers = await tx.user.findMany({
				where: { id: { in: targetUserIds } },
				select: { id: true, isActive: true }
			});
			const freshUserMap = new Map(freshUsers.map((u) => [u.id, u]));

			const freshActor = freshUserMap.get(actor.id);
			if (!freshActor || !freshActor.isActive) {
				throw new AppError('UNAUTHENTICATED', 'Akun pengguna sudah tidak aktif.');
			}

			const freshBorrower = freshUserMap.get(borrowerId);
			if (!freshBorrower) {
				throw new AppError('VALIDATION_ERROR', 'Akun peminjam tidak ditemukan.', {
					field: 'borrowerId'
				});
			}
			if (!freshBorrower.isActive) {
				throw new AppError(
					'INVALID_STATUS_TRANSITION',
					'Akun peminjam sedang tidak aktif dan tidak dapat menerima pinjaman.',
					{ field: 'borrowerId', borrowerId },
					409
				);
			}

			// 3. Kunci & validasi ulang satu Evidence hanya boleh dipakai sekali di dalam transaksi (L4)
			await validateAndAssertEvidenceUnused(tx, {
				actor,
				evidenceIds: evidenceIdsList,
				expectedPurpose: 'CHECKOUT',
				actionLabel: 'peminjaman'
			});

			const assets = await tx.asset.findMany({
				where: { id: { in: Array.from(uniqueAssetIds) } },
				select: {
					...ordinaryAssetSelect,
					category: true,
					accessories: true,
					loanItems: {
						where: { returnedAt: null },
						take: 1,
						include: {
							loan: {
								include: {
									borrower: { select: { name: true } }
								}
							}
						}
					},
					custodyAssignments: {
						where: { endedAt: null },
						take: 1,
						select: { id: true }
					}
				}
			});

			if (assets.length !== uniqueAssetIds.size) {
				throw new AppError('NOT_FOUND', 'Salah satu barang tidak ditemukan.');
			}

			const assetMap = new Map(assets.map((a) => [a.id, a]));

			// BR-01 & 2C K1: Barang hanya bisa dipinjam bila status = AVAILABLE dan tidak memiliki AssetAssignment custody terbuka
			for (const item of normalizedItems) {
				const asset = assetMap.get(item.assetId)!;
				if (asset.status !== 'AVAILABLE' || asset.custodyAssignments.length > 0) {
					const holder =
						asset.custodyAssignments.length > 0
							? null
							: (asset.loanItems[0]?.loan.borrower.name ?? null);
					throw new AppError(
						'ASSET_NOT_AVAILABLE',
						`Barang ${asset.code} (${asset.name}) sedang tidak tersedia (status: ${asset.status}).`,
						{
							assetId: asset.id,
							code: asset.code,
							status: asset.status,
							...(holder ? { currentHolder: holder } : {})
						}
					);
				}
			}

			// BR-08: Bila Category.requiresApproval = true, masuk PENDING_APPROVAL
			const requiresApproval = assets.some((a) => a.category.requiresApproval);
			const nextLoanStatus: LoanStatus = requiresApproval ? 'PENDING_APPROVAL' : 'ACTIVE';
			const nextAssetStatus = requiresApproval ? 'PENDING_APPROVAL' : 'BORROWED';

			// Kunci dan ubah status tiap barang secara atomik dalam urutan assetId ASC baku (L5) untuk mencegah deadlock 40P01 (#12)
			const sortedItemsForLock = [...normalizedItems].sort((a, b) =>
				a.assetId < b.assetId ? -1 : a.assetId > b.assetId ? 1 : 0
			);
			for (const item of sortedItemsForLock) {
				const asset = assetMap.get(item.assetId)!;
				trackAssetRowLockInTest(tx, asset.id);
				const updatedCount = await tx.asset.updateMany({
					where: {
						id: asset.id,
						status: 'AVAILABLE',
						version: asset.version
					},
					data: {
						status: nextAssetStatus,
						version: { increment: 1 }
					}
				});

				if (updatedCount.count === 0) {
					throw new AppError(
						'ALREADY_BORROWED_CONFLICT',
						`Barang ${asset.code} baru saja dipinjam oleh pengguna lain pada saat bersamaan.`,
						{ assetId: asset.id, code: asset.code }
					);
				}
			}

			const loan = await tx.loan.create({
				data: {
					borrowerId,
					createdById: actor.id,
					purpose: input.purpose.trim(),
					purposeNote: input.purposeNote?.trim() || null,
					expectedReturnAt,
					status: nextLoanStatus,
					clientOpId: input.clientOpId ?? null,
					items: {
						create: normalizedItems.map((item) => {
							const asset = assetMap.get(item.assetId)!;
							const checksToCreate =
								item.accessoryChecks && item.accessoryChecks.length > 0
									? item.accessoryChecks
									: asset.accessories.map((acc) => ({
											name: acc.name,
											quantity: acc.quantity,
											outOk: true
										}));

							return {
								assetId: item.assetId,
								checkoutEvidenceId: item.checkoutEvidenceId ?? input.evidenceId ?? null,
								...(checksToCreate.length > 0
									? {
											accessoryChecks: {
												create: checksToCreate.map((c) => ({
													name: c.name,
													quantity: c.quantity ?? 1,
													outOk: c.outOk ?? true
												}))
											}
										}
									: {})
							};
						})
					}
				},
				include: LOAN_DETAIL_INCLUDE
			});

			await writeAuditLog(tx, {
				actorId: actor.id,
				action: 'LOAN_CREATED',
				entityType: 'Loan',
				entityId: loan.id,
				after: {
					borrowerId: loan.borrowerId,
					status: loan.status,
					purpose: loan.purpose,
					expectedReturnAt: loan.expectedReturnAt.toISOString(),
					assetIds: normalizedItems.map((i) => i.assetId)
				},
				ip: ip ?? null
			});

			for (const item of normalizedItems) {
				const asset = assetMap.get(item.assetId)!;
				await writeAuditLog(tx, {
					actorId: actor.id,
					action: 'ASSET_STATUS_CHANGED',
					entityType: 'Asset',
					entityId: asset.id,
					before: { status: 'AVAILABLE' },
					after: { status: nextAssetStatus, loanId: loan.id },
					ip: ip ?? null
				});
			}

			return { loan, idempotentReplay: false };
		});

		return txResult;
	} catch (err) {
		if (err instanceof AppError) throw err;

		// Tangkap pelanggaran unique partial index one_active_loan_per_asset atau clientOpId dari PostgreSQL
		if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
			const target = JSON.stringify(err.meta ?? '');
			if (!outerTx && input.clientOpId && target.includes('clientOpId')) {
				const existing = await prisma.loan.findUnique({
					where: { clientOpId: input.clientOpId },
					include: LOAN_DETAIL_INCLUDE
				});
				if (existing) {
					if (existing.borrowerId !== borrowerId && existing.createdById !== actor.id) {
						throw new AppError(
							'DUPLICATE_OPERATION',
							'clientOpId sudah digunakan oleh operasi pengguna lain.'
						);
					}
					return { loan: existing, idempotentReplay: true };
				}
			}
			if (target.includes('checkoutEvidenceId') || target.includes('evidence')) {
				throw new AppError(
					'DUPLICATE_OPERATION',
					'Foto bukti (Evidence) ini sudah pernah digunakan dan tidak boleh dipakai ulang.'
				);
			}
			throw new AppError(
				'ALREADY_BORROWED_CONFLICT',
				'Barang sedang dipinjam oleh pengguna lain (ditolak oleh constraint database BR-02).'
			);
		}

		throw err;
	}
}

export async function returnLoanItem(
	actor: PolicyUser | null | undefined,
	loanItemId: string,
	input: z.infer<typeof returnLoanItemSchema>,
	ip?: string,
	outerTx?: DbTx
) {
	if (!actor || actor.isActive === false) {
		throw new AppError('UNAUTHENTICATED', 'Sesi login tidak valid.');
	}

	const db = outerTx ?? prisma;

	const existingItem = await db.loanItem.findUnique({
		where: { id: loanItemId },
		include: {
			loan: true,
			asset: { select: ordinaryAssetSelect },
			accessoryChecks: true
		}
	});

	if (!existingItem) {
		throw new AppError('NOT_FOUND', 'Data item peminjaman tidak ditemukan.');
	}

	assertCan(actor, 'loan:return', { borrowerId: existingItem.loan.borrowerId });

	if (existingItem.returnedAt !== null) {
		// Pemulihan idempoten bila pengembalian milik pengguna sendiri dengan foto bukti yang sama sudah berhasil
		// sebelum SyncOperation tercatat (mencegah CONFLICT palsu saat kirim ulang)
		if (existingItem.returnEvidenceId === input.evidenceId) {
			const existingLoan = await db.loan.findUniqueOrThrow({
				where: { id: existingItem.loanId },
				include: LOAN_DETAIL_INCLUDE
			});
			return {
				loanItem: existingItem,
				asset: existingItem.asset,
				loan: existingLoan
			};
		}

		throw new AppError('INVALID_STATUS_TRANSITION', 'Barang ini sudah dikembalikan sebelumnya.', {
			returnedAt: existingItem.returnedAt.toISOString()
		});
	}

	if (existingItem.loan.status !== 'ACTIVE') {
		throw new AppError(
			'INVALID_STATUS_TRANSITION',
			`Peminjaman berstatus ${existingItem.loan.status} tidak dapat diproses pengembaliannya.`
		);
	}

	// BR-09 (S-03): Pengembalian wajib foto kondisi + pilihan kondisi. Bila DAMAGED: catatan kerusakan wajib DAN foto detail kerusakan (purpose = DAMAGE) wajib
	const normalizedDamageEvidenceId = input.damageEvidenceId?.trim() || null;
	if (input.returnCondition === 'DAMAGED') {
		if (!input.damageNote || input.damageNote.trim().length < 3) {
			throw new AppError(
				'VALIDATION_ERROR',
				'Catatan detail kerusakan wajib diisi saat mengembalikan barang dalam kondisi rusak (BR-09).',
				{ field: 'damageNote' }
			);
		}
		if (!normalizedDamageEvidenceId) {
			throw new AppError(
				'EVIDENCE_REQUIRED',
				'Foto detail kerusakan (damageEvidenceId ber-purpose DAMAGE) wajib disertakan saat mengembalikan barang dalam kondisi rusak (BR-09).',
				{ field: 'damageEvidenceId' }
			);
		}
		if (normalizedDamageEvidenceId === input.evidenceId) {
			throw new AppError(
				'DUPLICATE_OPERATION',
				'Foto detail kerusakan harus berupa foto terpisah dari foto kondisi umum pengembalian (BR-09).',
				{ evidenceId: normalizedDamageEvidenceId }
			);
		}
	}

	const precheckIds = normalizedDamageEvidenceId
		? [input.evidenceId, normalizedDamageEvidenceId]
		: [input.evidenceId];
	const precheckEvidences = await db.evidence.findMany({
		where: { id: { in: precheckIds } }
	});
	const precheckMap = new Map(precheckEvidences.map((ev) => [ev.id, ev]));

	const evidence = precheckMap.get(input.evidenceId);
	if (!evidence) {
		throw new AppError('EVIDENCE_REQUIRED', 'Foto bukti pengembalian tidak ditemukan.');
	}

	validateEvidenceOwnershipAndPurpose({
		evidences: [evidence],
		actor,
		expectedPurpose: 'RETURN',
		actionLabel: 'pengembalian'
	});

	if (normalizedDamageEvidenceId) {
		const damageEv = precheckMap.get(normalizedDamageEvidenceId);
		if (!damageEv) {
			throw new AppError('EVIDENCE_REQUIRED', 'Foto detail kerusakan tidak ditemukan.', {
				field: 'damageEvidenceId'
			});
		}
		validateEvidenceOwnershipAndPurpose({
			evidences: [damageEv],
			actor,
			expectedPurpose: 'DAMAGE',
			actionLabel: 'detail kerusakan'
		});
	}

	const nextAssetStatus = input.returnCondition === 'DAMAGED' ? 'DAMAGED' : 'AVAILABLE';
	if (!isValidAssetStatusTransition(existingItem.asset.status, nextAssetStatus)) {
		throw new AppError(
			'INVALID_STATUS_TRANSITION',
			`Transisi status barang dari ${existingItem.asset.status} ke ${nextAssetStatus} tidak sah.`
		);
	}

	const now = new Date();

	const result = await runInTx(outerTx, async (tx) => {
		// 1. Kunci eksklusif tingkat pinjaman (L3) agar terserialisasi penuh dengan return paralel, handover, dan penetapan LOST
		await lockLoan(tx, existingItem.loanId);

		const freshItem = await tx.loanItem.findUnique({
			where: { id: loanItemId },
			include: {
				loan: true,
				asset: { select: ordinaryAssetSelect }
			}
		});
		if (!freshItem) {
			throw new AppError('NOT_FOUND', 'Data item peminjaman tidak ditemukan.');
		}

		assertCan(actor, 'loan:return', { borrowerId: freshItem.loan.borrowerId });

		if (freshItem.returnedAt !== null) {
			if (freshItem.returnEvidenceId === input.evidenceId) {
				const existingLoan = await tx.loan.findUniqueOrThrow({
					where: { id: freshItem.loanId },
					include: LOAN_DETAIL_INCLUDE
				});
				return {
					loanItem: freshItem,
					asset: freshItem.asset,
					loan: existingLoan
				};
			}

			throw new AppError('INVALID_STATUS_TRANSITION', 'Barang ini sudah dikembalikan sebelumnya.', {
				returnedAt: freshItem.returnedAt.toISOString()
			});
		}

		if (freshItem.loan.status !== 'ACTIVE') {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				`Peminjaman berstatus ${freshItem.loan.status} tidak dapat diproses pengembaliannya.`
			);
		}

		if (!isValidAssetStatusTransition(freshItem.asset.status, nextAssetStatus)) {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				`Transisi status barang dari ${freshItem.asset.status} ke ${nextAssetStatus} tidak sah.`
			);
		}

		// 2. Kunci & pastikan Evidence pengembalian (dan foto detail kerusakan bila ada) sekali pakai di L4
		await validateMultiPurposeEvidencesUnused(tx, {
			actor,
			entries: [
				{
					evidenceId: input.evidenceId,
					expectedPurpose: 'RETURN',
					actionLabel: 'pengembalian'
				},
				...(normalizedDamageEvidenceId
					? [
							{
								evidenceId: normalizedDamageEvidenceId,
								expectedPurpose: 'DAMAGE' as const,
								actionLabel: 'detail kerusakan'
							}
						]
					: [])
			]
		});

		// 3. Klaim atomik pengembalian LoanItem (returnedAt: null)
		const claimedItem = await tx.loanItem.updateMany({
			where: {
				id: loanItemId,
				returnedAt: null
			},
			data: {
				returnedAt: now,
				returnCondition: input.returnCondition,
				returnEvidenceId: input.evidenceId,
				damageEvidenceId: input.returnCondition === 'DAMAGED' ? normalizedDamageEvidenceId : null,
				damageNote: input.damageNote?.trim() || null
			}
		});

		if (claimedItem.count === 0) {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				'Barang ini sudah dikembalikan sebelumnya (klaim atomik gagal).'
			);
		}

		const updatedItem = await tx.loanItem.findUniqueOrThrow({
			where: { id: loanItemId }
		});

		if (input.accessoryChecks && input.accessoryChecks.length > 0) {
			for (const check of input.accessoryChecks) {
				if (check.id) {
					await tx.accessoryCheck.updateMany({
						where: { id: check.id, loanItemId },
						data: { returnOk: check.returnOk }
					});
				} else if (check.name) {
					await tx.accessoryCheck.updateMany({
						where: { loanItemId, name: check.name },
						data: { returnOk: check.returnOk }
					});
				}
			}
		} else {
			await tx.accessoryCheck.updateMany({
				where: { loanItemId },
				data: { returnOk: true }
			});
		}

		// 4. Klaim atomik status & versi Asset (L5) agar tidak pernah menimpa status LOST / perubahan paralel lain
		trackAssetRowLockInTest(tx, freshItem.assetId);
		const claimedAsset = await tx.asset.updateMany({
			where: {
				id: freshItem.assetId,
				status: freshItem.asset.status,
				version: freshItem.asset.version
			},
			data: {
				status: nextAssetStatus,
				version: { increment: 1 }
			}
		});

		if (claimedAsset.count === 0) {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				'Status atau versi barang telah berubah oleh proses lain.'
			);
		}

		const updatedAsset = await tx.asset.findUniqueOrThrow({
			where: { id: freshItem.assetId },
			select: ordinaryAssetSelect
		});

		await writeAuditLog(tx, {
			actorId: actor.id,
			action: 'LOAN_ITEM_RETURNED',
			entityType: 'LoanItem',
			entityId: loanItemId,
			before: { returnedAt: null, assetStatus: freshItem.asset.status },
			after: {
				returnedAt: now.toISOString(),
				returnCondition: input.returnCondition,
				returnEvidenceId: input.evidenceId,
				damageEvidenceId: input.returnCondition === 'DAMAGED' ? normalizedDamageEvidenceId : null,
				damageNote: input.damageNote?.trim() || null,
				assetStatus: nextAssetStatus
			},
			ip: ip ?? null
		});

		await writeAuditLog(tx, {
			actorId: actor.id,
			action: 'ASSET_STATUS_CHANGED',
			entityType: 'Asset',
			entityId: freshItem.assetId,
			before: { status: freshItem.asset.status },
			after: {
				status: nextAssetStatus,
				loanId: freshItem.loanId,
				returnCondition: input.returnCondition
			},
			ip: ip ?? null
		});

		const remainingActiveCount = await tx.loanItem.count({
			where: {
				loanId: freshItem.loanId,
				returnedAt: null
			}
		});

		if (remainingActiveCount === 0) {
			const claimedLoan = await tx.loan.updateMany({
				where: {
					id: freshItem.loanId,
					status: 'ACTIVE'
				},
				data: {
					status: 'COMPLETED',
					completedAt: now
				}
			});

			if (claimedLoan.count > 0) {
				await writeAuditLog(tx, {
					actorId: actor.id,
					action: 'LOAN_COMPLETED',
					entityType: 'Loan',
					entityId: freshItem.loanId,
					before: { status: 'ACTIVE' },
					after: { status: 'COMPLETED', completedAt: now.toISOString() },
					ip: ip ?? null
				});

				await supersedePendingHandoversForLoan(tx, {
					loanId: freshItem.loanId,
					actorId: actor.id,
					reason: 'LOAN_COMPLETED',
					ip: ip ?? null
				});
			}
		}

		const updatedLoan = await tx.loan.findUniqueOrThrow({
			where: { id: freshItem.loanId },
			include: LOAN_DETAIL_INCLUDE
		});

		return {
			loanItem: updatedItem,
			asset: updatedAsset,
			loan: updatedLoan
		};
	});

	return result;
}

export async function approveLoan(
	actor: PolicyUser | null | undefined,
	loanId: string,
	ip?: string
) {
	assertCan(actor, 'loan:approve');
	const adminActor = actor;

	const existing = await prisma.loan.findUnique({
		where: { id: loanId },
		include: { items: { include: { asset: { select: ordinaryAssetSelect } } } }
	});
	if (!existing) {
		throw new AppError('NOT_FOUND', 'Peminjaman tidak ditemukan.');
	}
	if (existing.status !== 'PENDING_APPROVAL') {
		throw new AppError(
			'INVALID_STATUS_TRANSITION',
			`Hanya peminjaman berstatus PENDING_APPROVAL yang dapat disetujui (saat ini: ${existing.status}).`
		);
	}

	const now = new Date();
	const updated = await prisma.$transaction(async (tx) => {
		// Kunci user (L2) lalu pinjaman (L3) sebelum klaim status dan barang (L5) (#13)
		await lockUsers(tx, [adminActor.id, existing.borrowerId]);
		await assertNoOpenClearance(tx, existing.borrowerId);
		await lockLoan(tx, loanId);

		const [freshAdmin, freshBorrower] = await Promise.all([
			tx.user.findUnique({
				where: { id: adminActor.id },
				select: { id: true, isActive: true, role: true }
			}),
			tx.user.findUnique({
				where: { id: existing.borrowerId },
				select: { id: true, isActive: true }
			})
		]);

		if (!freshAdmin || !freshAdmin.isActive || freshAdmin.role !== 'ADMIN') {
			throw new AppError('FORBIDDEN', 'Akun Admin pelaku sudah tidak aktif atau tidak berwenang.');
		}
		if (!freshBorrower || !freshBorrower.isActive) {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				'Peminjaman tidak dapat disetujui karena akun peminjam sudah tidak aktif.',
				{ borrowerId: existing.borrowerId },
				409
			);
		}

		const approveAssetIds = existing.items.map((i) => i.assetId);
		const conflictingCustodyCount = await tx.assetAssignment.count({
			where: { assetId: { in: approveAssetIds }, endedAt: null }
		});
		if (conflictingCustodyCount > 0) {
			throw new AppError(
				'ASSET_NOT_AVAILABLE',
				'Salah satu barang dalam peminjaman ini telah dialokasikan tetap (custody) dan tidak dapat dipinjam.',
				{ loanId },
				409
			);
		}

		// Klaim atomik status Loan PENDING_APPROVAL -> ACTIVE (#8)
		const claimedLoan = await tx.loan.updateMany({
			where: {
				id: loanId,
				borrowerId: existing.borrowerId,
				status: 'PENDING_APPROVAL'
			},
			data: {
				status: 'ACTIVE',
				approvedById: adminActor.id,
				approvedAt: now
			}
		});

		if (claimedLoan.count === 0) {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				'Peminjaman ini sudah diproses (disetujui atau ditolak) oleh Admin lain.'
			);
		}

		const sortedApproveItems = [...existing.items].sort((a, b) =>
			a.assetId < b.assetId ? -1 : a.assetId > b.assetId ? 1 : 0
		);
		for (const item of sortedApproveItems) {
			if (!isValidAssetStatusTransition(item.asset.status, 'BORROWED')) {
				throw new AppError(
					'INVALID_STATUS_TRANSITION',
					`Barang ${item.asset.code} tidak dalam status PENDING_APPROVAL.`
				);
			}
			trackAssetRowLockInTest(tx, item.assetId);
			const claimedAsset = await tx.asset.updateMany({
				where: {
					id: item.assetId,
					status: 'PENDING_APPROVAL'
				},
				data: { status: 'BORROWED', version: { increment: 1 } }
			});
			if (claimedAsset.count === 0) {
				throw new AppError(
					'INVALID_STATUS_TRANSITION',
					`Barang ${item.asset.code} tidak dalam status PENDING_APPROVAL.`
				);
			}
			await writeAuditLog(tx, {
				actorId: adminActor.id,
				action: 'ASSET_STATUS_CHANGED',
				entityType: 'Asset',
				entityId: item.assetId,
				before: { status: 'PENDING_APPROVAL' },
				after: { status: 'BORROWED', loanId },
				ip: ip ?? null
			});
		}

		const loan = await tx.loan.findUniqueOrThrow({
			where: { id: loanId },
			include: LOAN_DETAIL_INCLUDE
		});

		await writeAuditLog(tx, {
			actorId: adminActor.id,
			action: 'LOAN_APPROVED',
			entityType: 'Loan',
			entityId: loanId,
			before: { status: 'PENDING_APPROVAL' },
			after: { status: 'ACTIVE', approvedAt: now.toISOString() },
			ip: ip ?? null
		});

		return loan;
	}, DEFAULT_TX_OPTIONS);

	return { loan: updated };
}

export async function rejectLoan(
	actor: PolicyUser | null | undefined,
	loanId: string,
	reason: string,
	ip?: string
) {
	assertCan(actor, 'loan:approve');
	const adminActor = actor;

	const existing = await prisma.loan.findUnique({
		where: { id: loanId },
		include: { items: { include: { asset: { select: ordinaryAssetSelect } } } }
	});
	if (!existing) {
		throw new AppError('NOT_FOUND', 'Peminjaman tidak ditemukan.');
	}
	if (existing.status !== 'PENDING_APPROVAL') {
		throw new AppError(
			'INVALID_STATUS_TRANSITION',
			'Hanya peminjaman berstatus PENDING_APPROVAL yang dapat ditolak.'
		);
	}

	const now = new Date();
	const updated = await prisma.$transaction(async (tx) => {
		await lockLoan(tx, loanId);

		// Klaim atomik status Loan PENDING_APPROVAL -> REJECTED (#8)
		const claimedLoan = await tx.loan.updateMany({
			where: {
				id: loanId,
				status: 'PENDING_APPROVAL'
			},
			data: {
				status: 'REJECTED',
				rejectedReason: reason.trim(),
				completedAt: now
			}
		});

		if (claimedLoan.count === 0) {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				'Peminjaman ini sudah diproses (disetujui atau ditolak) oleh Admin lain.'
			);
		}

		const sortedRejectItems = [...existing.items].sort((a, b) =>
			a.assetId < b.assetId ? -1 : a.assetId > b.assetId ? 1 : 0
		);
		for (const item of sortedRejectItems) {
			if (!isValidAssetStatusTransition(item.asset.status, 'AVAILABLE')) {
				throw new AppError(
					'INVALID_STATUS_TRANSITION',
					`Barang ${item.asset.code} tidak dalam status PENDING_APPROVAL.`
				);
			}
			trackAssetRowLockInTest(tx, item.assetId);
			const claimedAsset = await tx.asset.updateMany({
				where: {
					id: item.assetId,
					status: 'PENDING_APPROVAL'
				},
				data: { status: 'AVAILABLE', version: { increment: 1 } }
			});
			if (claimedAsset.count === 0) {
				throw new AppError(
					'INVALID_STATUS_TRANSITION',
					`Barang ${item.asset.code} tidak dalam status PENDING_APPROVAL.`
				);
			}
			await writeAuditLog(tx, {
				actorId: adminActor.id,
				action: 'ASSET_STATUS_CHANGED',
				entityType: 'Asset',
				entityId: item.assetId,
				before: { status: 'PENDING_APPROVAL' },
				after: { status: 'AVAILABLE', loanId, reason: 'LOAN_REJECTED' },
				ip: ip ?? null
			});
		}

		// Penting: Isi returnedAt pada LoanItem peminjaman yang ditolak agar unique index one_active_loan_per_asset bebas kembali
		await tx.loanItem.updateMany({
			where: { loanId },
			data: { returnedAt: now }
		});

		await supersedePendingHandoversForLoan(tx, {
			loanId,
			actorId: adminActor.id,
			reason: 'LOAN_REJECTED',
			ip: ip ?? null
		});

		const loan = await tx.loan.findUniqueOrThrow({
			where: { id: loanId },
			include: LOAN_DETAIL_INCLUDE
		});

		await writeAuditLog(tx, {
			actorId: adminActor.id,
			action: 'LOAN_REJECTED',
			entityType: 'Loan',
			entityId: loanId,
			before: { status: 'PENDING_APPROVAL' },
			after: { status: 'REJECTED', rejectedReason: reason.trim() },
			ip: ip ?? null
		});

		return loan;
	}, DEFAULT_TX_OPTIONS);

	return { loan: updated };
}

export async function cancelLoan(
	actor: PolicyUser | null | undefined,
	loanId: string,
	reason?: string | null,
	ip?: string
) {
	if (!actor || actor.isActive === false) {
		throw new AppError('UNAUTHENTICATED', 'Sesi login tidak valid.');
	}

	const existing = await prisma.loan.findUnique({
		where: { id: loanId },
		include: { items: { include: { asset: { select: ordinaryAssetSelect } } } }
	});
	if (!existing) {
		throw new AppError('NOT_FOUND', 'Peminjaman tidak ditemukan.');
	}

	assertCan(actor, 'loan:cancel', { borrowerId: existing.borrowerId });

	if (existing.status !== 'PENDING_APPROVAL') {
		throw new AppError(
			'INVALID_STATUS_TRANSITION',
			`Hanya peminjaman berstatus PENDING_APPROVAL yang dapat dibatalkan (saat ini: ${existing.status}).`
		);
	}

	const trimmedReason = reason?.trim() || null;
	const now = new Date();

	const updated = await prisma.$transaction(async (tx) => {
		await lockLoan(tx, loanId);

		const freshLoan = await tx.loan.findUnique({
			where: { id: loanId },
			include: { items: { include: { asset: { select: ordinaryAssetSelect } } } }
		});
		if (!freshLoan) {
			throw new AppError('NOT_FOUND', 'Peminjaman tidak ditemukan.');
		}

		assertCan(actor, 'loan:cancel', { borrowerId: freshLoan.borrowerId });

		if (freshLoan.status !== 'PENDING_APPROVAL') {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				`Hanya peminjaman berstatus PENDING_APPROVAL yang dapat dibatalkan (saat ini: ${freshLoan.status}).`
			);
		}

		const claimedLoan = await tx.loan.updateMany({
			where: {
				id: loanId,
				status: 'PENDING_APPROVAL'
			},
			data: {
				status: 'CANCELLED',
				completedAt: now
			}
		});

		if (claimedLoan.count === 0) {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				'Peminjaman ini sudah diproses (disetujui, ditolak, atau dibatalkan) oleh pengguna lain.'
			);
		}

		const sortedCancelItems = [...freshLoan.items].sort((a, b) =>
			a.assetId < b.assetId ? -1 : a.assetId > b.assetId ? 1 : 0
		);
		for (const item of sortedCancelItems) {
			if (!isValidAssetStatusTransition(item.asset.status, 'AVAILABLE')) {
				throw new AppError(
					'INVALID_STATUS_TRANSITION',
					`Barang ${item.asset.code} tidak dalam status PENDING_APPROVAL.`
				);
			}
			trackAssetRowLockInTest(tx, item.assetId);
			const claimedAsset = await tx.asset.updateMany({
				where: {
					id: item.assetId,
					status: 'PENDING_APPROVAL'
				},
				data: { status: 'AVAILABLE', version: { increment: 1 } }
			});
			if (claimedAsset.count === 0) {
				throw new AppError(
					'INVALID_STATUS_TRANSITION',
					`Barang ${item.asset.code} tidak dalam status PENDING_APPROVAL.`
				);
			}
			await writeAuditLog(tx, {
				actorId: actor.id,
				action: 'ASSET_STATUS_CHANGED',
				entityType: 'Asset',
				entityId: item.assetId,
				before: { status: 'PENDING_APPROVAL' },
				after: { status: 'AVAILABLE', loanId, reason: 'LOAN_CANCELLED' },
				ip: ip ?? null
			});
		}

		// Bebaskan unique partial index one_active_loan_per_asset (returnedAt IS NULL) agar barang dapat segera dipinjam lagi
		await tx.loanItem.updateMany({
			where: { loanId },
			data: { returnedAt: now }
		});

		await supersedePendingHandoversForLoan(tx, {
			loanId,
			actorId: actor.id,
			reason: 'LOAN_CANCELLED',
			ip: ip ?? null
		});

		const loan = await tx.loan.findUniqueOrThrow({
			where: { id: loanId },
			include: LOAN_DETAIL_INCLUDE
		});

		await writeAuditLog(tx, {
			actorId: actor.id,
			action: 'LOAN_CANCELLED',
			entityType: 'Loan',
			entityId: loanId,
			before: { status: 'PENDING_APPROVAL' },
			after: {
				status: 'CANCELLED',
				completedAt: now.toISOString(),
				...(trimmedReason ? { reason: trimmedReason } : {})
			},
			ip: ip ?? null
		});

		return loan;
	}, DEFAULT_TX_OPTIONS);

	return { loan: updated };
}

export async function listLoans(
	actor: PolicyUser | null | undefined,
	params: {
		page?: number;
		pageSize?: number;
		status?: LoanStatus;
		overdueOnly?: boolean;
		borrowerId?: string;
	} = {}
) {
	if (!actor || actor.isActive === false) {
		throw new AppError('UNAUTHENTICATED', 'Sesi login tidak valid.');
	}

	const page = Math.max(1, params.page ?? 1);
	const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 20));
	const skip = (page - 1) * pageSize;
	const now = new Date();

	// Bagian 3.2 & R-09: BORROWER hanya melihat miliknya, OFFICER melihat peminjaman yang ia buat/pinjam atau tangani lewat Handover, ADMIN melihat semua
	const roleWhere: Prisma.LoanWhereInput =
		actor.role === 'ADMIN'
			? {}
			: actor.role === 'OFFICER'
				? {
						OR: [
							{ createdById: actor.id },
							{ borrowerId: actor.id },
							{
								handovers: {
									some: {
										OR: [{ giverId: actor.id }, { receiverId: actor.id }]
									}
								}
							}
						]
					}
				: { borrowerId: actor.id };

	const where: Prisma.LoanWhereInput = {
		...roleWhere,
		...(params.status ? { status: params.status } : {}),
		...(params.borrowerId && actor.role === 'ADMIN' ? { borrowerId: params.borrowerId } : {}),
		...(params.overdueOnly
			? {
					status: 'ACTIVE',
					expectedReturnAt: { lt: now },
					items: { some: { returnedAt: null } }
				}
			: {})
	};

	const [total, loans] = await Promise.all([
		prisma.loan.count({ where }),
		prisma.loan.findMany({
			where,
			orderBy: { createdAt: 'desc' },
			skip,
			take: pageSize,
			include: LOAN_DETAIL_INCLUDE
		})
	]);

	// Bagian 5.2 (#5): "Terlambat" hanya berlaku untuk peminjaman yang sudah ACTIVE (barang benar-benar sudah keluar gudang)
	const items = loans.map((l) => {
		const isLoanActive = l.status === 'ACTIVE';
		const hasActiveItems = l.items.some((i) => i.returnedAt === null);
		const isOverdue = isLoanActive && hasActiveItems && l.expectedReturnAt < now;
		return {
			...l,
			isOverdue,
			items: l.items.map((item) => ({
				...item,
				isOverdue: isLoanActive && item.returnedAt === null && l.expectedReturnAt < now,
				checkoutSignedUrl: item.checkoutEvidence
					? createEvidenceSignedUrl(item.checkoutEvidence.id, item.checkoutEvidence.imageKey).url
					: null,
				returnSignedUrl: item.returnEvidence
					? createEvidenceSignedUrl(item.returnEvidence.id, item.returnEvidence.imageKey).url
					: null,
				damageSignedUrl: item.damageEvidence
					? createEvidenceSignedUrl(item.damageEvidence.id, item.damageEvidence.imageKey).url
					: null
			}))
		};
	});

	return {
		items,
		pagination: {
			page,
			pageSize,
			total,
			totalPages: Math.max(1, Math.ceil(total / pageSize))
		}
	};
}

export async function getLoanDetail(actor: PolicyUser | null | undefined, loanId: string) {
	if (!actor || actor.isActive === false) {
		throw new AppError('UNAUTHENTICATED', 'Sesi login tidak valid.');
	}

	const loan = await prisma.loan.findUnique({
		where: { id: loanId },
		include: LOAN_DETAIL_INCLUDE
	});

	if (!loan) {
		throw new AppError('NOT_FOUND', 'Peminjaman tidak ditemukan.');
	}

	const handledByOfficer =
		actor.role === 'OFFICER' &&
		loan.handovers.some((h) => h.giverId === actor.id || h.receiverId === actor.id);

	if (
		!can(actor, 'loan:read', {
			borrowerId: loan.borrowerId,
			createdById: loan.createdById,
			handledByOfficer
		})
	) {
		throw new AppError('FORBIDDEN', 'Anda tidak memiliki akses untuk melihat peminjaman ini.');
	}

	const now = new Date();
	const isLoanActive = loan.status === 'ACTIVE';
	const hasActiveItems = loan.items.some((i) => i.returnedAt === null);

	return {
		loan: {
			...loan,
			isOverdue: isLoanActive && hasActiveItems && loan.expectedReturnAt < now,
			items: loan.items.map((item) => ({
				...item,
				isOverdue: isLoanActive && item.returnedAt === null && loan.expectedReturnAt < now,
				checkoutSignedUrl: item.checkoutEvidence
					? createEvidenceSignedUrl(item.checkoutEvidence.id, item.checkoutEvidence.imageKey).url
					: null,
				returnSignedUrl: item.returnEvidence
					? createEvidenceSignedUrl(item.returnEvidence.id, item.returnEvidence.imageKey).url
					: null,
				damageSignedUrl: item.damageEvidence
					? createEvidenceSignedUrl(item.damageEvidence.id, item.damageEvidence.imageKey).url
					: null
			}))
		}
	};
}

export async function getDashboardSummary(actor: PolicyUser | null | undefined) {
	assertCan(actor, 'report:read');

	const now = new Date();

	const [
		lowStockCount,
		assetGroups,
		activeLoansCount,
		activeLoanItemsCount,
		overdueLoanItemsCount,
		pendingApprovalsCount,
		unconfirmedHandoversCount,
		riskReviewCount,
		recentLoans
	] = await Promise.all([
		prisma.consumableItem.count({
			where: { isActive: true, stock: { lte: prisma.consumableItem.fields.minStock } }
		}),
		prisma.asset.groupBy({
			by: ['status'],
			_count: { _all: true }
		}),
		prisma.loan.count({
			where: { status: 'ACTIVE' }
		}),
		prisma.loanItem.count({
			where: { returnedAt: null, loan: { status: 'ACTIVE' } }
		}),
		prisma.loanItem.count({
			where: {
				returnedAt: null,
				loan: {
					status: 'ACTIVE',
					expectedReturnAt: { lt: now }
				}
			}
		}),
		prisma.loan.count({
			where: { status: 'PENDING_APPROVAL' }
		}),
		prisma.handover.count({
			where: {
				documentNo: null,
				loan: { status: 'ACTIVE' },
				OR: [{ giverConfirmedAt: null }, { receiverConfirmedAt: null }]
			}
		}),
		prisma.evidence.count({
			where: {
				riskLevel: { in: ['NEEDS_REVIEW', 'SUSPICIOUS'] }
			}
		}),
		prisma.loan.findMany({
			where: {
				status: { in: ['ACTIVE', 'PENDING_APPROVAL'] }
			},
			orderBy: { createdAt: 'desc' },
			take: 10,
			include: LOAN_DETAIL_INCLUDE
		})
	]);

	const assetsByStatus: Record<string, number> = {
		AVAILABLE: 0,
		PENDING_APPROVAL: 0,
		BORROWED: 0,
		ASSIGNED: 0,
		DAMAGED: 0,
		IN_MAINTENANCE: 0,
		LOST: 0,
		RETIRED: 0
	};
	let totalAssets = 0;
	for (const g of assetGroups) {
		assetsByStatus[g.status] = g._count._all;
		totalAssets += g._count._all;
	}

	return {
		lowStockCount,
		totalAssets,
		assetsByStatus,
		loans: {
			activeLoansCount,
			activeLoanItemsCount,
			overdueLoanItemsCount,
			pendingApprovalsCount,
			unconfirmedHandoversCount,
			riskReviewCount
		},
		recentLoans: recentLoans.map((l) => {
			const hasActive = l.items.some((i) => i.returnedAt === null);
			return {
				id: l.id,
				status: l.status,
				purpose: l.purpose,
				expectedReturnAt: l.expectedReturnAt,
				createdAt: l.createdAt,
				isOverdue: l.status === 'ACTIVE' && hasActive && l.expectedReturnAt < now,
				borrower: l.borrower,
				items: l.items.map((item) => ({
					id: item.id,
					returnedAt: item.returnedAt,
					asset: {
						id: item.asset.id,
						code: item.asset.code,
						name: item.asset.name,
						status: item.asset.status
					},
					riskLevel: item.checkoutEvidence?.riskLevel ?? 'NORMAL',
					riskReasons: item.checkoutEvidence?.riskReasons ?? []
				}))
			};
		})
	};
}
