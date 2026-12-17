import { assertNoOpenClearance } from './clearanceGuard';
import { randomBytes } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '$lib/server/db';
import { DEFAULT_TX_OPTIONS, runInTx, writeAuditLog, type DbTx } from '$lib/server/audit';
import { lockLoan, lockUsers } from '$lib/server/locks';
import { assertCan, type PolicyUser } from '$lib/server/policy';
import { createEvidenceSignedUrl } from '$lib/server/storage';
import { AppError } from '$lib/shared/errors';
import { validateAndAssertEvidenceUnused } from './evidenceService';
import type { z } from 'zod';
import type {
	confirmHandoverSchema,
	createHandoverSchema
} from '$lib/shared/schemas/handoverShift';

const HANDOVER_CONFIRMATION_SLA_MS = 24 * 60 * 60 * 1000; // 24 jam (Bagian 21 No. 10)
const SUPERSEDED_PREFIX = 'SUPERSEDED-';

const HANDOVER_INCLUDE = {
	giver: {
		select: { id: true, name: true, email: true, role: true }
	},
	receiver: {
		select: { id: true, name: true, email: true, role: true }
	},
	evidence: {
		include: { location: true }
	},
	loan: {
		include: {
			borrower: {
				select: { id: true, name: true, email: true, role: true }
			},
			items: {
				include: {
					asset: {
						select: { id: true, code: true, name: true, status: true }
					}
				}
			}
		}
	}
} satisfies Prisma.HandoverInclude;

const JAKARTA_DATE_PARTS = new Intl.DateTimeFormat('en-CA', {
	timeZone: 'Asia/Jakarta',
	year: 'numeric',
	month: '2-digit',
	day: '2-digit'
});

export function generateHandoverDocumentNo(now = new Date()): string {
	const parts = JAKARTA_DATE_PARTS.formatToParts(now);
	const year = parts.find((p) => p.type === 'year')?.value ?? String(now.getUTCFullYear());
	const month =
		parts.find((p) => p.type === 'month')?.value ?? String(now.getUTCMonth() + 1).padStart(2, '0');
	const day =
		parts.find((p) => p.type === 'day')?.value ?? String(now.getUTCDate()).padStart(2, '0');
	const randPart = randomBytes(3).toString('hex').toUpperCase();
	return `BA-${year}${month}${day}-${randPart}`;
}

export function generateSupersededMarker(handoverId: string): string {
	return `${SUPERSEDED_PREFIX}${handoverId.trim()}`;
}

/**
 * Menandai seluruh serah terima belum terkonfirmasi penuh (documentNo: null) pada suatu Loan
 * menjadi SUPERSEDED-* ketika pinjaman ditutup (COMPLETED / REJECTED) agar tidak menjadi data menggantung (#14).
 */
export async function supersedePendingHandoversForLoan(
	tx: DbTx,
	params: {
		loanId: string;
		actorId: string;
		reason: string;
		ip?: string | null;
	}
): Promise<string[]> {
	const pendingHandovers = await tx.handover.findMany({
		where: {
			loanId: params.loanId,
			documentNo: null,
			OR: [{ giverConfirmedAt: null }, { receiverConfirmedAt: null }]
		},
		select: { id: true }
	});

	const supersededIds: string[] = [];
	for (const stale of pendingHandovers) {
		const marker = generateSupersededMarker(stale.id);
		const claimed = await tx.handover.updateMany({
			where: { id: stale.id, documentNo: null },
			data: { documentNo: marker }
		});
		if (claimed.count > 0) {
			supersededIds.push(stale.id);
			await writeAuditLog(tx, {
				actorId: params.actorId,
				action: 'HANDOVER_SUPERSEDED',
				entityType: 'Handover',
				entityId: stale.id,
				before: { documentNo: null },
				after: {
					documentNo: marker,
					reason: params.reason,
					loanId: params.loanId
				},
				ip: params.ip ?? null
			});
		}
	}

	return supersededIds;
}

async function validateHandoverEvidence(
	tx: DbTx,
	actor: PolicyUser,
	evidenceId: string
): Promise<void> {
	await validateAndAssertEvidenceUnused(tx, {
		actor,
		evidenceIds: [evidenceId],
		expectedPurpose: 'HANDOVER',
		actionLabel: 'serah terima'
	});
}

function formatHandoverRecord(h: Prisma.HandoverGetPayload<{ include: typeof HANDOVER_INCLUDE }>) {
	const isSuperseded = Boolean(h.documentNo?.startsWith(SUPERSEDED_PREFIX));
	const isConfirmed = !isSuperseded && Boolean(h.giverConfirmedAt && h.receiverConfirmedAt);
	const ageMs = Date.now() - h.createdAt.getTime();
	return {
		...h,
		isConfirmed,
		isSuperseded,
		isOverdueConfirmation:
			h.loan.status === 'ACTIVE' &&
			!isConfirmed &&
			!isSuperseded &&
			ageMs > HANDOVER_CONFIRMATION_SLA_MS,
		evidenceSignedUrl: h.evidence
			? createEvidenceSignedUrl(h.evidence.id, h.evidence.imageKey).url
			: null
	};
}

/**
 * Memeriksa apakah sudah pernah ada serah terima yang selesai dikonfirmasi kedua pihak (BA-*) pada suatu Loan.
 */
async function hasConfirmedHandoverForLoan(
	tx: DbTx,
	loanId: string,
	excludeHandoverId?: string
): Promise<boolean> {
	const confirmed = await tx.handover.findFirst({
		where: {
			loanId,
			...(excludeHandoverId ? { id: { not: excludeHandoverId } } : {}),
			giverConfirmedAt: { not: null },
			receiverConfirmedAt: { not: null },
			NOT: {
				documentNo: { startsWith: SUPERSEDED_PREFIX }
			}
		},
		select: { id: true }
	});
	return confirmed !== null;
}

/**
 * Memeriksa apakah pasangan (giver, receiver) sah terhadap pemegang Loan saat ini:
 * - Pemberi adalah pemegang saat ini (giverId === currentHolderId), ATAU
 * - Kasus penyerahan fisik awal oleh petugas/admin ke peminjam awal (receiverId === currentHolderId),
 *   HANYA bila belum pernah ada serah terima terkonfirmasi (BA-*) sebelumnya pada pinjaman tersebut.
 */
function verifyGiverEligibility(params: {
	giverId: string;
	giverRole: string;
	receiverId: string;
	currentHolderId: string;
	hasConfirmedHandover: boolean;
}): { valid: boolean; isOfficerInitialDelivery: boolean } {
	const isCurrentHolder = params.giverId === params.currentHolderId;
	const isOfficerInitialDelivery =
		!params.hasConfirmedHandover &&
		(params.giverRole === 'OFFICER' || params.giverRole === 'ADMIN') &&
		params.receiverId === params.currentHolderId;

	return {
		valid: isCurrentHolder || isOfficerInitialDelivery,
		isOfficerInitialDelivery
	};
}

export async function createHandover(
	actor: PolicyUser | null | undefined,
	input: z.input<typeof createHandoverSchema>,
	ip?: string,
	outerTx?: DbTx
) {
	if (!actor || actor.isActive === false) {
		throw new AppError('UNAUTHENTICATED', 'Sesi login tidak valid.');
	}

	const giverId = input.giverId ?? actor.id;
	const receiverId = input.receiverId;

	// BR-20: Handover hanya dibuat bila ada dua pihak berbeda
	if (giverId === receiverId) {
		throw new AppError(
			'VALIDATION_ERROR',
			'Serah terima hanya dapat dibuat bila ada dua pihak yang berbeda (pemberi dan penerima tidak boleh orang yang sama, BR-20).'
		);
	}

	const created = await runInTx(outerTx, async (tx) => {
		// Urutan lock baku: L2 (userIds ASC) -> L3 (loanId) -> L4 (evidenceId)
		await lockUsers(tx, [giverId, receiverId]);
		await assertNoOpenClearance(tx, receiverId);
		await lockLoan(tx, input.loanId);

		const loan = await tx.loan.findUnique({
			where: { id: input.loanId },
			include: {
				items: { where: { returnedAt: null } }
			}
		});

		if (!loan) {
			throw new AppError('NOT_FOUND', 'Data peminjaman tidak ditemukan.');
		}

		if (loan.status !== 'ACTIVE' || loan.items.length === 0) {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				`Serah terima hanya dapat dibuat untuk peminjaman berstatus ACTIVE yang masih memiliki barang keluar (saat ini: ${loan.status}).`,
				{ loanId: loan.id, loanStatus: loan.status },
				409
			);
		}

		assertCan(actor, 'handover:create', {
			giverId,
			receiverId,
			borrowerId: loan.borrowerId
		});

		const [giverUser, receiverUser, alreadyHasConfirmed] = await Promise.all([
			tx.user.findUnique({ where: { id: giverId } }),
			tx.user.findUnique({ where: { id: receiverId } }),
			hasConfirmedHandoverForLoan(tx, loan.id)
		]);

		if (!giverUser || !giverUser.isActive) {
			throw new AppError('VALIDATION_ERROR', 'Pengguna pemberi tidak ditemukan atau tidak aktif.');
		}
		if (!receiverUser || !receiverUser.isActive) {
			throw new AppError('VALIDATION_ERROR', 'Pengguna penerima tidak ditemukan atau tidak aktif.');
		}

		const eligibility = verifyGiverEligibility({
			giverId,
			giverRole: giverUser.role,
			receiverId,
			currentHolderId: loan.borrowerId,
			hasConfirmedHandover: alreadyHasConfirmed
		});

		if (!eligibility.valid) {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				'Konflik serah terima: pihak pemberi bukan pemegang barang saat ini atau penyerahan awal sudah pernah diselesaikan.',
				{
					giverId,
					currentHolderId: loan.borrowerId
				},
				409
			);
		}

		if (input.evidenceId) {
			await validateHandoverEvidence(tx, actor, input.evidenceId);
		}

		const now = new Date();
		const giverConfirmedAt = (input.autoConfirmGiver ?? true) && actor.id === giverId ? now : null;

		const handover = await tx.handover.create({
			data: {
				loanId: loan.id,
				giverId,
				receiverId,
				giverConfirmedAt,
				receiverConfirmedAt: null,
				evidenceId: input.evidenceId ?? null,
				documentNo: null
			},
			include: HANDOVER_INCLUDE
		});

		await writeAuditLog(tx, {
			actorId: actor.id,
			action: 'HANDOVER_CREATED',
			entityType: 'Handover',
			entityId: handover.id,
			after: {
				loanId: handover.loanId,
				giverId: handover.giverId,
				receiverId: handover.receiverId,
				giverConfirmedAt: handover.giverConfirmedAt?.toISOString() ?? null,
				evidenceId: handover.evidenceId
			},
			ip: ip ?? null
		});

		return handover;
	});

	return {
		handover: formatHandoverRecord(created)
	};
}

export async function confirmHandover(
	actor: PolicyUser | null | undefined,
	handoverId: string,
	input: z.infer<typeof confirmHandoverSchema> = {},
	ip?: string,
	outerTx?: DbTx
) {
	if (!actor || actor.isActive === false) {
		throw new AppError('UNAUTHENTICATED', 'Sesi login tidak valid.');
	}

	const db = outerTx ?? prisma;

	// Baca kolom imutabel (loanId, giverId, receiverId) untuk menentukan urutan kunci L2 -> L3
	const existing = await db.handover.findUnique({
		where: { id: handoverId },
		select: {
			id: true,
			loanId: true,
			giverId: true,
			receiverId: true,
			loan: { select: { borrowerId: true } }
		}
	});

	if (!existing) {
		throw new AppError('NOT_FOUND', 'Data serah terima tidak ditemukan.');
	}

	assertCan(actor, 'handover:confirm', {
		giverId: existing.giverId,
		receiverId: existing.receiverId,
		borrowerId: existing.loan.borrowerId
	});

	const isGiver = actor.id === existing.giverId;
	const isReceiver = actor.id === existing.receiverId;

	// Bagian 7.2 & 11.2: Konfirmasi serah terima wajib dilakukan oleh kedua pihak yang bersangkutan (giver atau receiver)
	if (!isGiver && !isReceiver) {
		throw new AppError(
			'FORBIDDEN',
			'Konfirmasi serah terima hanya dapat ditekan oleh pihak pemberi atau pihak penerima yang bersangkutan.'
		);
	}

	let staleCleanupNeededForLoanId: string | null = null;
	let staleCleanupConflictError: AppError | null = null;

	const updated = await runInTx(outerTx, async (tx) => {
		// Urutan lock baku: L2 (userIds ASC) -> L3 (loanId) -> L4 (evidenceId)
		await lockUsers(tx, [existing.giverId, existing.receiverId]);
		await assertNoOpenClearance(tx, existing.receiverId);
		await lockLoan(tx, existing.loanId);

		// Baca ulang seluruh state di dalam transaksi setelah kunci diperoleh untuk mencegah TOCTOU & balapan antar-handover
		const freshHandover = await tx.handover.findUniqueOrThrow({
			where: { id: handoverId },
			include: HANDOVER_INCLUDE
		});

		const freshLoan = await tx.loan.findUniqueOrThrow({
			where: { id: freshHandover.loanId },
			include: {
				items: { where: { returnedAt: null } }
			}
		});

		assertCan(actor, 'handover:confirm', {
			giverId: freshHandover.giverId,
			receiverId: freshHandover.receiverId,
			borrowerId: freshLoan.borrowerId
		});

		if (freshHandover.documentNo?.startsWith(SUPERSEDED_PREFIX)) {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				'Konflik serah terima: serah terima ini sudah kedaluwarsa karena barang telah diserahterimakan ke pihak lain.',
				{
					handoverId: freshHandover.id,
					currentHolderId: freshLoan.borrowerId
				},
				409
			);
		}

		if (freshLoan.status !== 'ACTIVE' || freshLoan.items.length === 0) {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				`Serah terima tidak dapat dikonfirmasi karena peminjaman sudah tidak aktif atau barang telah dikembalikan (status: ${freshLoan.status}).`,
				{ loanId: freshHandover.loanId, loanStatus: freshLoan.status },
				409
			);
		}

		// Bila pihak ini sudah pernah mengonfirmasi dan tidak mengirim evidenceId baru, kembalikan secara idempoten
		const alreadyConfirmedByActor =
			(isGiver && freshHandover.giverConfirmedAt !== null) ||
			(isReceiver && freshHandover.receiverConfirmedAt !== null);
		const hasNewEvidence = Boolean(
			input.evidenceId && input.evidenceId !== freshHandover.evidenceId
		);
		if (alreadyConfirmedByActor && !hasNewEvidence) {
			return freshHandover;
		}

		// Pastikan kedua pihak (pemberi & penerima) masih aktif di dalam transaksi (BR-16)
		const [giverUser, receiverUser, alreadyHasConfirmed] = await Promise.all([
			tx.user.findUnique({
				where: { id: freshHandover.giverId },
				select: { id: true, role: true, isActive: true }
			}),
			tx.user.findUnique({
				where: { id: freshHandover.receiverId },
				select: { id: true, role: true, isActive: true }
			}),
			hasConfirmedHandoverForLoan(tx, freshHandover.loanId, handoverId)
		]);

		if (!giverUser?.isActive || !receiverUser?.isActive) {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				'Serah terima tidak dapat dikonfirmasi karena akun pihak pemberi atau penerima sudah tidak aktif.',
				{
					handoverId: freshHandover.id,
					giverActive: Boolean(giverUser?.isActive),
					receiverActive: Boolean(receiverUser?.isActive)
				},
				409
			);
		}

		// 2. Pastikan pemberi adalah pemegang saat ini, atau kasus penyerahan awal satu kali oleh petugas ke peminjam awal
		const eligibility = verifyGiverEligibility({
			giverId: freshHandover.giverId,
			giverRole: giverUser.role,
			receiverId: freshHandover.receiverId,
			currentHolderId: freshLoan.borrowerId,
			hasConfirmedHandover: alreadyHasConfirmed
		});

		if (!eligibility.valid) {
			const conflictErr = new AppError(
				'INVALID_STATUS_TRANSITION',
				'Konflik serah terima: pihak pemberi bukan lagi pemegang barang saat ini.',
				{
					handoverId: freshHandover.id,
					giverId: freshHandover.giverId,
					currentHolderId: freshLoan.borrowerId
				},
				409
			);
			if (!outerTx) {
				staleCleanupNeededForLoanId = freshHandover.loanId;
				staleCleanupConflictError = conflictErr;
				return freshHandover;
			}
			throw conflictErr;
		}

		if (hasNewEvidence && input.evidenceId) {
			if (freshHandover.evidenceId !== null) {
				throw new AppError(
					'DUPLICATE_OPERATION',
					'Serah terima ini sudah memiliki foto bukti yang terlampir dan tidak dapat ditimpa.',
					{ existingEvidenceId: freshHandover.evidenceId, attemptedEvidenceId: input.evidenceId },
					409
				);
			}
			await validateHandoverEvidence(tx, actor, input.evidenceId);
		}

		const now = new Date();
		const nextGiverConfirmedAt = isGiver
			? (freshHandover.giverConfirmedAt ?? now)
			: freshHandover.giverConfirmedAt;
		const nextReceiverConfirmedAt = isReceiver
			? (freshHandover.receiverConfirmedAt ?? now)
			: freshHandover.receiverConfirmedAt;

		const bothConfirmed = Boolean(nextGiverConfirmedAt && nextReceiverConfirmedAt);
		const nextDocumentNo =
			bothConfirmed && !freshHandover.documentNo
				? generateHandoverDocumentNo(now)
				: freshHandover.documentNo;

		const handover = await tx.handover.update({
			where: { id: handoverId },
			data: {
				giverConfirmedAt: nextGiverConfirmedAt,
				receiverConfirmedAt: nextReceiverConfirmedAt,
				...(input.evidenceId ? { evidenceId: input.evidenceId } : {}),
				...(nextDocumentNo ? { documentNo: nextDocumentNo } : {})
			},
			include: HANDOVER_INCLUDE
		});

		// Pilihan (a): Setelah serah terima dikonfirmasi kedua pihak, pemegang barang berpindah ke penerima
		// (Tidak berpindah bila kasus petugas menyerahkan fisik awal ke peminjam yang memang sudah tercatat sebagai borrowerId)
		const previousBorrowerId = freshLoan.borrowerId;
		const holderTransferred =
			bothConfirmed &&
			!eligibility.isOfficerInitialDelivery &&
			previousBorrowerId !== freshHandover.receiverId;

		const supersededHandoverIds: string[] = [];

		if (holderTransferred) {
			const claimedLoanTransfer = await tx.loan.updateMany({
				where: {
					id: freshHandover.loanId,
					status: 'ACTIVE',
					borrowerId: previousBorrowerId
				},
				data: {
					borrowerId: freshHandover.receiverId
				}
			});

			if (claimedLoanTransfer.count === 0) {
				throw new AppError(
					'INVALID_STATUS_TRANSITION',
					'Konflik serah terima: status atau pemegang peminjaman telah berubah secara bersamaan.',
					{ loanId: freshHandover.loanId },
					409
				);
			}

			await writeAuditLog(tx, {
				actorId: actor.id,
				action: 'LOAN_HOLDER_TRANSFERRED',
				entityType: 'Loan',
				entityId: freshHandover.loanId,
				before: { borrowerId: previousBorrowerId },
				after: {
					borrowerId: freshHandover.receiverId,
					handoverId: handover.id,
					documentNo: handover.documentNo
				},
				ip: ip ?? null
			});
		}

		// 3. Bila serah terima ini selesai (bothConfirmed), batalkan serah terima lain yang masih menunggu dan tidak lagi sah
		if (bothConfirmed) {
			const effectiveHolderId = holderTransferred ? freshHandover.receiverId : previousBorrowerId;
			const otherPendingHandovers = await tx.handover.findMany({
				where: {
					loanId: freshHandover.loanId,
					id: { not: handoverId },
					documentNo: null,
					OR: [{ giverConfirmedAt: null }, { receiverConfirmedAt: null }]
				},
				include: {
					giver: { select: { role: true } }
				}
			});

			for (const stale of otherPendingHandovers) {
				// Setelah bothConfirmed, loan sudah memiliki confirmed handover sehingga penyerahan awal petugas lain juga tidak lagi sah
				const staleValid = stale.giverId === effectiveHolderId;
				if (!staleValid) {
					const marker = generateSupersededMarker(stale.id);
					const claimedStale = await tx.handover.updateMany({
						where: { id: stale.id, documentNo: null },
						data: { documentNo: marker }
					});
					if (claimedStale.count > 0) {
						supersededHandoverIds.push(stale.id);
						await writeAuditLog(tx, {
							actorId: actor.id,
							action: 'HANDOVER_SUPERSEDED',
							entityType: 'Handover',
							entityId: stale.id,
							before: { documentNo: null },
							after: {
								documentNo: marker,
								supersededByHandoverId: handover.id,
								newHolderId: effectiveHolderId
							},
							ip: ip ?? null
						});
					}
				}
			}
		}

		await writeAuditLog(tx, {
			actorId: actor.id,
			action: 'HANDOVER_CONFIRMED',
			entityType: 'Handover',
			entityId: handover.id,
			before: {
				giverConfirmedAt: freshHandover.giverConfirmedAt?.toISOString() ?? null,
				receiverConfirmedAt: freshHandover.receiverConfirmedAt?.toISOString() ?? null,
				documentNo: freshHandover.documentNo
			},
			after: {
				confirmedByRole: isGiver ? 'GIVER' : 'RECEIVER',
				giverConfirmedAt: handover.giverConfirmedAt?.toISOString() ?? null,
				receiverConfirmedAt: handover.receiverConfirmedAt?.toISOString() ?? null,
				documentNo: handover.documentNo,
				holderTransferred,
				newHolderId: holderTransferred ? freshHandover.receiverId : previousBorrowerId,
				...(supersededHandoverIds.length > 0 ? { supersededHandoverIds } : {})
			},
			ip: ip ?? null
		});

		if (holderTransferred) {
			return tx.handover.findUniqueOrThrow({
				where: { id: handoverId },
				include: HANDOVER_INCLUDE
			});
		}

		return handover;
	});

	if (staleCleanupNeededForLoanId && staleCleanupConflictError) {
		const targetLoanId = staleCleanupNeededForLoanId;
		await prisma.$transaction(async (tx) => {
			await lockLoan(tx, targetLoanId);
			const currentLoan = await tx.loan.findUnique({
				where: { id: targetLoanId },
				select: { id: true, borrowerId: true }
			});
			if (!currentLoan) return;
			const hasConfirmed = await hasConfirmedHandoverForLoan(tx, targetLoanId);
			const staleHandovers = await tx.handover.findMany({
				where: {
					loanId: targetLoanId,
					documentNo: null,
					OR: [{ giverConfirmedAt: null }, { receiverConfirmedAt: null }]
				},
				include: {
					giver: { select: { role: true } }
				}
			});
			for (const stale of staleHandovers) {
				const staleCheck = verifyGiverEligibility({
					giverId: stale.giverId,
					giverRole: stale.giver.role,
					receiverId: stale.receiverId,
					currentHolderId: currentLoan.borrowerId,
					hasConfirmedHandover: hasConfirmed
				});
				if (!staleCheck.valid) {
					const marker = generateSupersededMarker(stale.id);
					const claimedStale = await tx.handover.updateMany({
						where: { id: stale.id, documentNo: null },
						data: { documentNo: marker }
					});
					if (claimedStale.count > 0) {
						await writeAuditLog(tx, {
							actorId: actor.id,
							action: 'HANDOVER_SUPERSEDED',
							entityType: 'Handover',
							entityId: stale.id,
							before: { documentNo: null },
							after: {
								documentNo: marker,
								reason: 'GIVER_NOT_CURRENT_HOLDER',
								currentHolderId: currentLoan.borrowerId
							},
							ip: ip ?? null
						});
					}
				}
			}
		}, DEFAULT_TX_OPTIONS);
		throw staleCleanupConflictError;
	}

	return {
		handover: formatHandoverRecord(updated)
	};
}

export async function listHandovers(
	actor: PolicyUser | null | undefined,
	params: {
		loanId?: string;
		unconfirmedOnly?: boolean;
		participantSearch?: string;
		page?: number;
		pageSize?: number;
	} = {}
) {
	if (!actor || actor.isActive === false) {
		throw new AppError('UNAUTHENTICATED', 'Sesi login tidak valid.');
	}

	const page = Math.max(1, params.page ?? 1);
	const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 20));
	const skip = (page - 1) * pageSize;

	const andFilters: Prisma.HandoverWhereInput[] = [];

	if (actor.role !== 'ADMIN' && actor.role !== 'OFFICER') {
		andFilters.push({
			OR: [{ giverId: actor.id }, { receiverId: actor.id }, { loan: { borrowerId: actor.id } }]
		});
	}

	if (params.loanId) {
		andFilters.push({ loanId: params.loanId });
	}

	if (params.unconfirmedOnly) {
		andFilters.push({
			documentNo: null,
			loan: { status: 'ACTIVE' },
			OR: [{ giverConfirmedAt: null }, { receiverConfirmedAt: null }]
		});
	}

	const where: Prisma.HandoverWhereInput = andFilters.length > 0 ? { AND: andFilters } : {};

	const trimmedParticipantSearch = params.participantSearch?.trim() || '';
	const participantWhere: Prisma.UserWhereInput = {
		isActive: true,
		id: { not: actor.id },
		...(trimmedParticipantSearch
			? {
					OR: [
						{ name: { contains: trimmedParticipantSearch, mode: 'insensitive' as const } },
						...(actor.role === 'BORROWER'
							? []
							: [{ email: { contains: trimmedParticipantSearch, mode: 'insensitive' as const } }])
					]
				}
			: {})
	};

	const [total, rows, rawParticipants] = await Promise.all([
		prisma.handover.count({ where }),
		prisma.handover.findMany({
			where,
			orderBy: { createdAt: 'desc' },
			skip,
			take: pageSize,
			include: HANDOVER_INCLUDE
		}),
		// #8 & S-10: Batasi kandidat penerima serah terima (maks 100 per pencarian, selain diri sendiri) dan jangan sertakan/buka pencarian email untuk BORROWER
		prisma.user.findMany({
			where: participantWhere,
			orderBy: { name: 'asc' },
			take: 100,
			select: {
				id: true,
				name: true,
				role: true,
				...(actor.role === 'BORROWER' ? {} : { email: true })
			}
		})
	]);

	const participants = rawParticipants.map((p) =>
		actor.role === 'BORROWER' ? { id: p.id, name: p.name, role: p.role } : p
	);

	return {
		items: rows.map(formatHandoverRecord),
		participants,
		pagination: {
			page,
			pageSize,
			total,
			totalPages: Math.max(1, Math.ceil(total / pageSize))
		}
	};
}
