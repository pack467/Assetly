import { ZodError } from 'zod';
import { Prisma, type PrismaClient, type SyncStatus } from '@prisma/client';
import { prisma } from '$lib/server/db';
import { writeAuditLog, type DbTx } from '$lib/server/audit';
import { lockSyncOp } from '$lib/server/locks';
import type { PolicyUser } from '$lib/server/policy';
import { DEFAULT_RISK_CONFIG } from '$lib/server/risk';
import { AppError, type ErrorCode } from '$lib/shared/errors';
import { createLoanSchema, returnLoanItemSchema } from '$lib/shared/schemas/loan';
import {
	closeShiftSchema,
	confirmHandoverSchema,
	createHandoverSchema,
	openShiftSchema
} from '$lib/shared/schemas/handoverShift';
import type { SyncBatchRequestInput, SyncOperationItemInput } from '$lib/shared/schemas/sync';
import { createLoan, returnLoanItem } from './loanService';
import { confirmHandover, createHandover } from './handoverService';
import { closeShift, openShift } from './shiftService';

const CONFLICT_ERROR_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
	'ASSET_NOT_AVAILABLE',
	'ALREADY_BORROWED_CONFLICT',
	'INVALID_STATUS_TRANSITION'
]);

const NON_TRANSIENT_PRISMA_SYNC_REJECT_CODES: ReadonlySet<string> = new Set<string>([
	'P2000',
	'P2003',
	'P2011',
	'P2014',
	'P2025'
]);

const MAX_CLIENT_FUTURE_SKEW_MS = DEFAULT_RISK_CONFIG.futureToleranceSec * 1000; // 60 detik toleransi jam perangkat lebih cepat

export interface SyncOperationResultItem {
	clientOpId: string;
	type: string;
	status: SyncStatus;
	idempotentReplay: boolean;
	syncOperationId: string;
	code?: string;
	conflictReason: string | null;
	details?: Record<string, unknown>;
	data?: unknown;
}

async function executeSingleOperation(
	actor: PolicyUser,
	op: SyncOperationItemInput,
	clientCreatedAt: Date,
	ip: string | undefined,
	tx: DbTx
): Promise<unknown> {
	const rawPayload = op.payload ?? {};

	switch (op.type) {
		case 'LOAN_CREATE': {
			const parsed = createLoanSchema.parse({
				...rawPayload,
				clientOpId: op.clientOpId
			});
			const res = await createLoan(actor, parsed, ip, tx, {
				referenceNow: clientCreatedAt
			});
			return {
				loanId: res.loan.id,
				status: res.loan.status,
				recoveredReplay: res.idempotentReplay
			};
		}

		case 'LOAN_RETURN': {
			let loanItemId =
				typeof rawPayload.loanItemId === 'string' ? rawPayload.loanItemId.trim() : '';

			// Bila klien offline mengirim assetId, cari pemulihan idempoten berdasarkan returnEvidenceId lebih dulu,
			// lalu cari LoanItem aktif dengan memverifikasi bahwa pinjaman aktif tersebut tidak dibuat setelah clientCreatedAt (#5)
			if (!loanItemId && typeof rawPayload.assetId === 'string') {
				const assetId = rawPayload.assetId.trim();
				const evidenceIdCandidate =
					typeof rawPayload.evidenceId === 'string' ? rawPayload.evidenceId.trim() : '';

				if (evidenceIdCandidate) {
					const alreadyReturnedBySameEv = await tx.loanItem.findFirst({
						where: {
							assetId,
							returnEvidenceId: evidenceIdCandidate
						},
						select: { id: true }
					});
					if (alreadyReturnedBySameEv) {
						loanItemId = alreadyReturnedBySameEv.id;
					}
				}

				if (!loanItemId) {
					const activeLoanItem = await tx.loanItem.findFirst({
						where: {
							assetId,
							returnedAt: null,
							loan: { status: 'ACTIVE' }
						},
						select: {
							id: true,
							loanId: true,
							loan: {
								select: {
									id: true,
									borrowerId: true,
									borrower: {
										select: { name: true }
									},
									createdAt: true,
									clientOpId: true
								}
							}
						}
					});

					if (activeLoanItem) {
						const expectedLoanId =
							typeof rawPayload.loanId === 'string' ? rawPayload.loanId.trim() : '';
						if (expectedLoanId && activeLoanItem.loanId !== expectedLoanId) {
							throw new AppError(
								'INVALID_STATUS_TRANSITION',
								'Peminjaman aktif barang ini sudah berubah dari catatan offline.',
								{ expectedLoanId, activeLoanId: activeLoanItem.loanId },
								409
							);
						}

						const expectedBorrowerId =
							typeof rawPayload.borrowerId === 'string' ? rawPayload.borrowerId.trim() : '';
						if (expectedBorrowerId && activeLoanItem.loan.borrowerId !== expectedBorrowerId) {
							throw new AppError(
								'INVALID_STATUS_TRANSITION',
								'Peminjaman aktif barang ini milik peminjam yang berbeda dari catatan pengembalian offline.',
								{
									expectedBorrowerId,
									activeBorrowerId: activeLoanItem.loan.borrowerId
								},
								409
							);
						}

						const expectedHolderName =
							typeof rawPayload.expectedHolderName === 'string'
								? rawPayload.expectedHolderName.trim()
								: '';
						if (
							expectedHolderName &&
							activeLoanItem.loan.borrower.name.trim().toLowerCase() !==
								expectedHolderName.toLowerCase()
						) {
							throw new AppError(
								'INVALID_STATUS_TRANSITION',
								'Pemegang barang aktif saat ini berbeda dari pemegang pada catatan pengembalian offline.',
								{
									expectedHolderName,
									activeHolderName: activeLoanItem.loan.borrower.name
								},
								409
							);
						}

						let effectiveLoanStartedAt = activeLoanItem.loan.createdAt;
						if (activeLoanItem.loan.clientOpId) {
							const loanSyncOp = await tx.syncOperation.findUnique({
								where: { clientOpId: activeLoanItem.loan.clientOpId },
								select: { clientCreatedAt: true }
							});
							if (loanSyncOp && loanSyncOp.clientCreatedAt < effectiveLoanStartedAt) {
								effectiveLoanStartedAt = loanSyncOp.clientCreatedAt;
							}
						}

						let effectiveReturnCapturedAt = clientCreatedAt;
						if (evidenceIdCandidate) {
							const returnEv = await tx.evidence.findUnique({
								where: { id: evidenceIdCandidate },
								select: { takenAtDevice: true }
							});
							if (returnEv) {
								// Bila peminjam mengembalikan pinjamannya sendiri, beri toleransi 60d;
								// bila petugas/admin mengembalikan pinjaman milik orang lain tanpa loanItemId (T-01),
								// terapkan batas kausalitas ketat takenAtDevice agar tidak pernah menutup pinjaman baru orang lain.
								const skewAllowanceMs =
									activeLoanItem.loan.borrowerId === actor.id ? MAX_CLIENT_FUTURE_SKEW_MS : 0;
								const maxBoundedByEvidenceMs = returnEv.takenAtDevice.getTime() + skewAllowanceMs;
								if (maxBoundedByEvidenceMs < effectiveReturnCapturedAt.getTime()) {
									effectiveReturnCapturedAt = new Date(maxBoundedByEvidenceMs);
								}
							}
						}

						if (effectiveLoanStartedAt.getTime() > effectiveReturnCapturedAt.getTime()) {
							throw new AppError(
								'INVALID_STATUS_TRANSITION',
								'Peminjaman aktif saat ini dibuat setelah waktu pencatatan pengembalian offline sehingga tidak boleh ditutup.',
								{
									activeLoanId: activeLoanItem.loanId,
									loanStartedAt: effectiveLoanStartedAt.toISOString(),
									returnClientCreatedAt: effectiveReturnCapturedAt.toISOString()
								},
								409
							);
						}

						loanItemId = activeLoanItem.id;
					}
				}
			}

			if (!loanItemId) {
				throw new AppError(
					'INVALID_STATUS_TRANSITION',
					'Tidak ditemukan peminjaman aktif yang dapat dikembalikan untuk barang ini.'
				);
			}

			const parsed = returnLoanItemSchema.parse({
				...rawPayload,
				clientOpId: op.clientOpId
			});
			const res = await returnLoanItem(actor, loanItemId, parsed, ip, tx);
			return {
				loanItemId: res.loanItem.id,
				loanId: res.loan.id,
				assetStatus: res.asset.status
			};
		}

		case 'HANDOVER_CREATE': {
			const parsed = createHandoverSchema.parse(rawPayload);
			const res = await createHandover(actor, parsed, ip, tx);
			return { handoverId: res.handover.id, isConfirmed: res.handover.isConfirmed };
		}

		case 'HANDOVER_CONFIRM': {
			const handoverId =
				typeof rawPayload.handoverId === 'string' ? rawPayload.handoverId.trim() : '';
			if (!handoverId) {
				throw new AppError('VALIDATION_ERROR', 'handoverId wajib disertakan.');
			}
			const parsed = confirmHandoverSchema.parse(rawPayload);
			const res = await confirmHandover(actor, handoverId, parsed, ip, tx);
			return {
				handoverId: res.handover.id,
				isConfirmed: res.handover.isConfirmed,
				documentNo: res.handover.documentNo
			};
		}

		case 'SHIFT_OPEN': {
			const parsed = openShiftSchema.parse(rawPayload);
			const res = await openShift(actor, parsed, ip, tx);
			return { shiftId: res.shift.id, status: res.shift.status };
		}

		case 'SHIFT_CLOSE': {
			let shiftId = typeof rawPayload.shiftId === 'string' ? rawPayload.shiftId.trim() : '';
			if (!shiftId) {
				const openForUser = await tx.shift.findFirst({
					where: { userId: actor.id, status: 'OPEN' },
					select: { id: true }
				});
				if (openForUser) {
					shiftId = openForUser.id;
				} else {
					const latestClosedForUser = await tx.shift.findFirst({
						where: { userId: actor.id, status: 'CLOSED' },
						orderBy: { closedAt: 'desc' },
						select: { id: true }
					});
					if (latestClosedForUser) {
						shiftId = latestClosedForUser.id;
					}
				}
			}
			if (!shiftId) {
				throw new AppError(
					'INVALID_STATUS_TRANSITION',
					'Tidak ada shift terbuka yang dapat ditutup.'
				);
			}
			const parsed = closeShiftSchema.parse(rawPayload);
			const res = await closeShift(actor, shiftId, parsed, ip, tx);
			return { shiftId: res.shift.id, status: res.shift.status };
		}

		default:
			throw new AppError(
				'VALIDATION_ERROR',
				`Tipe operasi sinkronisasi tidak didukung: ${String(op.type)}`
			);
	}
}

async function saveSyncOperationInTx(
	tx: DbTx,
	params: {
		actorId: string;
		op: SyncOperationItemInput;
		clientCreatedAt: Date;
		status: SyncStatus;
		conflictReason: string | null;
		ip?: string;
	}
) {
	const existing = await tx.syncOperation.findUnique({
		where: { clientOpId: params.op.clientOpId }
	});
	if (existing) {
		return { record: existing, alreadyExisted: true };
	}

	const syncRecord = await tx.syncOperation.create({
		data: {
			clientOpId: params.op.clientOpId,
			userId: params.actorId,
			type: params.op.type,
			payload: params.op.payload as Prisma.InputJsonValue,
			status: params.status,
			conflictReason: params.conflictReason,
			clientCreatedAt: params.clientCreatedAt
		}
	});

	await writeAuditLog(tx, {
		actorId: params.actorId,
		action: `SYNC_OPERATION_${params.status}`,
		entityType: 'SyncOperation',
		entityId: syncRecord.id,
		after: {
			clientOpId: syncRecord.clientOpId,
			type: syncRecord.type,
			status: syncRecord.status,
			conflictReason: syncRecord.conflictReason,
			clientCreatedAt: params.clientCreatedAt.toISOString()
		},
		ip: params.ip ?? null
	});

	return { record: syncRecord, alreadyExisted: false };
}

function buildReplayOrHijackResult(
	existingSyncOp: {
		id: string;
		clientOpId: string;
		userId: string;
		type: string;
		status: SyncStatus;
		conflictReason: string | null;
	},
	actorId: string,
	requestedType: string
): SyncOperationResultItem {
	if (existingSyncOp.userId !== actorId) {
		return {
			clientOpId: existingSyncOp.clientOpId,
			type: requestedType,
			status: 'REJECTED',
			code: 'DUPLICATE_OPERATION',
			conflictReason: 'clientOpId sudah digunakan oleh pengguna lain.',
			idempotentReplay: false,
			syncOperationId: existingSyncOp.id
		};
	}

	return {
		clientOpId: existingSyncOp.clientOpId,
		type: existingSyncOp.type,
		status: existingSyncOp.status,
		conflictReason: existingSyncOp.conflictReason,
		idempotentReplay: true,
		syncOperationId: existingSyncOp.id
	};
}

/**
 * Ketika operasi domain gagal (mis. AppError / ZodError / pelanggaran constraint SQL),
 * transaksi utama sudah di-rollback (karena di PostgreSQL error SQL membuat transaksi berstatus aborted).
 * Fungsi ini mencatat status CONFLICT / REJECTED di transaksi singkat terpisah dengan penanganan P2002.
 */
async function recordFailedSyncOperationSeparately(
	dbClient: PrismaClient,
	actor: PolicyUser,
	op: SyncOperationItemInput,
	clientCreatedAt: Date,
	err: AppError | ZodError,
	ip?: string
): Promise<SyncOperationResultItem> {
	const isAppErr = err instanceof AppError;
	const isConflict = isAppErr && CONFLICT_ERROR_CODES.has(err.code);
	const syncStatus: SyncStatus = isConflict ? 'CONFLICT' : 'REJECTED';
	const errorCode: ErrorCode = isAppErr ? err.code : 'VALIDATION_ERROR';
	const reason = isAppErr
		? err.message
		: err.issues.map((i) => `${i.path.join('.') || 'payload'}: ${i.message}`).join('; ');

	try {
		return await dbClient.$transaction(
			async (errTx) => {
				await lockSyncOp(errTx, op.clientOpId);

				const { record, alreadyExisted } = await saveSyncOperationInTx(errTx, {
					actorId: actor.id,
					op,
					clientCreatedAt,
					status: syncStatus,
					conflictReason: reason,
					ip
				});

				if (alreadyExisted) {
					return buildReplayOrHijackResult(record, actor.id, op.type);
				}

				return {
					clientOpId: op.clientOpId,
					type: op.type,
					status: syncStatus,
					code: errorCode,
					conflictReason: reason,
					...(isAppErr && err.details ? { details: err.details } : {}),
					idempotentReplay: false,
					syncOperationId: record.id
				};
			},
			{
				maxWait: 15000,
				timeout: 15000
			}
		);
	} catch (recordErr) {
		if (recordErr instanceof Prisma.PrismaClientKnownRequestError && recordErr.code === 'P2002') {
			const existing = await dbClient.syncOperation.findUnique({
				where: { clientOpId: op.clientOpId }
			});
			if (existing) {
				return buildReplayOrHijackResult(existing, actor.id, op.type);
			}
		}
		throw recordErr;
	}
}

/**
 * Memproses satu operasi sinkronisasi dalam SATU transaksi database (1 koneksi per operasi)
 * di bawah kunci eksklusif PostgreSQL pg_advisory_xact_lock(hashtext(clientOpId)).
 * Bila operasi gagal, transaksi utama di-rollback penuh lalu hasil CONFLICT/REJECTED dicatat di transaksi singkat terpisah.
 */
async function processSingleSyncOperationWithLock(
	actor: PolicyUser,
	op: SyncOperationItemInput,
	clientCreatedAt: Date,
	isClientTimestampInvalidOrFuture: boolean,
	serverReceivedAt: Date,
	ip?: string,
	dbClient: PrismaClient = prisma
): Promise<SyncOperationResultItem> {
	try {
		return await dbClient.$transaction(
			async (lockTx) => {
				// 1. Kunci eksklusif tingkat transaksi PostgreSQL per clientOpId (L0)
				await lockSyncOp(lockTx, op.clientOpId);

				// 2. Cek apakah clientOpId sudah pernah tercatat di SyncOperation
				const existingSyncOp = await lockTx.syncOperation.findUnique({
					where: { clientOpId: op.clientOpId }
				});

				if (existingSyncOp) {
					return buildReplayOrHijackResult(existingSyncOp, actor.id, op.type);
				}

				if (isClientTimestampInvalidOrFuture) {
					throw new AppError(
						'VALIDATION_ERROR',
						'Waktu operasi perangkat (clientCreatedAt) tidak valid atau melampaui waktu server melebihi batas toleransi selisih jam 60 detik.',
						{
							clientCreatedAt: op.clientCreatedAt,
							serverReceivedAt: serverReceivedAt.toISOString(),
							maxFutureSkewSec: DEFAULT_RISK_CONFIG.futureToleranceSec
						}
					);
				}

				// 3. Eksekusi operasi domain & catat SyncOperation ACCEPTED di dalam transaksi lockTx yang sama (1 koneksi)
				const data = await executeSingleOperation(actor, op, clientCreatedAt, ip, lockTx);
				const { record, alreadyExisted } = await saveSyncOperationInTx(lockTx, {
					actorId: actor.id,
					op,
					clientCreatedAt,
					status: 'ACCEPTED',
					conflictReason: null,
					ip
				});

				return {
					clientOpId: op.clientOpId,
					type: op.type,
					status: record.status,
					conflictReason: record.conflictReason,
					idempotentReplay: alreadyExisted,
					syncOperationId: record.id,
					data
				};
			},
			{
				maxWait: 15000,
				timeout: 20000
			}
		);
	} catch (err) {
		// Transaksi lockTx di atas sudah di-rollback penuh dan koneksinya sudah dilepas kembali ke pool.
		if (err instanceof AppError || err instanceof ZodError) {
			return recordFailedSyncOperationSeparately(dbClient, actor, op, clientCreatedAt, err, ip);
		}

		// Pengaman tambahan: bila terjadi pelanggaran unique clientOpId (P2002), kembalikan hasil yang sudah tersimpan
		if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
			const existing = await dbClient.syncOperation.findUnique({
				where: { clientOpId: op.clientOpId }
			});
			if (existing) {
				return buildReplayOrHijackResult(existing, actor.id, op.type);
			}
		}

		// S-02: Petakan PrismaClientKnownRequestError non-transient (mis. P2003 FK gagal / P2025 baris hilang)
		// menjadi item REJECTED agar tidak meracuni seluruh batch /sync (error transient P2028/P2034 tetap dilempar 503).
		if (
			err instanceof Prisma.PrismaClientKnownRequestError &&
			NON_TRANSIENT_PRISMA_SYNC_REJECT_CODES.has(err.code)
		) {
			const reason =
				err.code === 'P2003'
					? 'Referensi data terkait tidak ditemukan atau sudah tidak berlaku di server.'
					: err.code === 'P2025'
						? 'Data sasaran operasi tidak ditemukan di server.'
						: 'Data operasi tidak memenuhi aturan integritas database.';
			const mappedErr = new AppError('VALIDATION_ERROR', reason, { prismaCode: err.code });
			return recordFailedSyncOperationSeparately(
				dbClient,
				actor,
				op,
				clientCreatedAt,
				mappedErr,
				ip
			);
		}
		throw err;
	}
}

/**
 * Memproses batch operasi antrean offline (Bagian 10.2 & 10.3 PROJECT_SPEC.md).
 */
export async function processSyncBatch(
	actor: PolicyUser | null | undefined,
	input: SyncBatchRequestInput,
	ip?: string,
	dbClient: PrismaClient = prisma,
	sessionId?: string | null
) {
	if (!actor || actor.isActive === false) {
		throw new AppError('UNAUTHENTICATED', 'Sesi login tidak valid.');
	}

	// Perbarui Session.lastSeenAt saat request /api/v1/sync berhasil terautentikasi (#6)
	await dbClient.session.updateMany({
		where: {
			...(sessionId ? { id: sessionId } : { userId: actor.id }),
			revokedAt: null
		},
		data: {
			lastSeenAt: new Date()
		}
	});

	const serverReceivedAt = new Date();
	const serverNowMs = serverReceivedAt.getTime();

	// Bagian 10.2: Server memproses operasi per pengguna berdasarkan clientCreatedAt,
	// menolak timestamp rusak / masa depan > +60 detik, dan menjepit (clamp) clientCreatedAt <= waktu server (#5)
	const indexedOps = input.operations.map((op, index) => {
		const parsedDate = new Date(op.clientCreatedAt);
		const rawMs = parsedDate.getTime();
		const isInvalid = Number.isNaN(rawMs);
		const isBeyondFutureSkew = !isInvalid && rawMs - serverNowMs > MAX_CLIENT_FUTURE_SKEW_MS;
		const clampedDate = isInvalid
			? serverReceivedAt
			: rawMs > serverNowMs
				? serverReceivedAt
				: parsedDate;

		return {
			op,
			index,
			clientCreatedAt: clampedDate,
			isClientTimestampInvalidOrFuture: isInvalid || isBeyondFutureSkew,
			sortTimestamp: isInvalid ? serverNowMs : rawMs
		};
	});

	indexedOps.sort((a, b) => {
		if (a.sortTimestamp !== b.sortTimestamp) return a.sortTimestamp - b.sortTimestamp;
		return a.index - b.index;
	});

	const results: SyncOperationResultItem[] = [];

	for (const entry of indexedOps) {
		const itemResult = await processSingleSyncOperationWithLock(
			actor,
			entry.op,
			entry.clientCreatedAt,
			entry.isClientTimestampInvalidOrFuture,
			serverReceivedAt,
			ip,
			dbClient
		);
		results.push(itemResult);
	}

	const summary = {
		total: results.length,
		acceptedCount: results.filter((r) => r.status === 'ACCEPTED').length,
		conflictCount: results.filter((r) => r.status === 'CONFLICT').length,
		rejectedCount: results.filter((r) => r.status === 'REJECTED').length,
		replayCount: results.filter((r) => r.idempotentReplay).length
	};

	return {
		summary,
		results
	};
}

export async function listSyncOperations(
	actor: PolicyUser | null | undefined,
	params: {
		status?: SyncStatus;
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

	const where: Prisma.SyncOperationWhereInput = {
		...(actor.role === 'ADMIN' ? {} : { userId: actor.id }),
		...(params.status ? { status: params.status } : {})
	};

	const [total, items] = await Promise.all([
		prisma.syncOperation.count({ where }),
		prisma.syncOperation.findMany({
			where,
			orderBy: { receivedAt: 'desc' },
			skip,
			take: pageSize
		})
	]);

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
