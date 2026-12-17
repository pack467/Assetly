import { createHash } from 'node:crypto';
import { Prisma, type EvidencePurpose } from '@prisma/client';
import { prisma } from '$lib/server/db';
import { writeAuditLog, type DbTx } from '$lib/server/audit';
import { lockEvidences } from '$lib/server/locks';
import { assertCan, type PolicyUser } from '$lib/server/policy';
import { evaluateEvidenceRisk, loadUserEvidenceRiskContext } from '$lib/server/risk';
import {
	createEvidenceSignedUrl,
	deletePrivateEvidenceFile,
	generateEvidenceImageKey,
	savePrivateEvidenceFile,
	validateJpegBuffer
} from '$lib/server/storage';
import { AppError } from '$lib/shared/errors';
import type { z } from 'zod';
import type { uploadEvidenceMetaSchema } from '$lib/shared/schemas/loan';

const STAGE_2C_EVIDENCE_PURPOSES = new Set<string>([
	'CUSTODY_ISSUE',
	'CUSTODY_RETURN',
	'CUSTODY_SERVICE_IN',
	'CUSTODY_SERVICE_OUT',
	'CUSTODY_DAMAGE',
	'PM_EXECUTION'
]);

export function isStage2cEvidencePurpose(purpose: string | null | undefined): boolean {
	return Boolean(purpose && STAGE_2C_EVIDENCE_PURPOSES.has(purpose));
}

export async function uploadEvidence(
	actor: PolicyUser | null | undefined,
	params: {
		meta: z.infer<typeof uploadEvidenceMetaSchema>;
		fileBuffer: Buffer;
	},
	ip?: string,
	sessionId?: string | null
) {
	assertCan(actor, 'asset:read');
	const currentUser = actor;
	const { meta, fileBuffer } = params;
	if (meta.purpose === 'MAINTENANCE') assertCan(actor, 'maintenance:manage');
	if (isStage2cEvidencePurpose(meta.purpose)) {
		assertCan(actor, 'evidence2c:upload', { purpose: meta.purpose });
	}
	const clientEvidenceKey = meta.clientEvidenceKey?.trim() || null;

	// BR-04 & §4.4: Foto bukti hanya boleh diambil lewat kamera aplikasi. Validasi juga sebelum replay.
	if (meta.captureSource.toUpperCase() !== 'CAMERA') {
		throw new AppError(
			'VALIDATION_ERROR',
			'Foto bukti hanya boleh diambil langsung dari kamera aplikasi. Unggah dari galeri ditolak (BR-04).',
			{ captureSource: meta.captureSource }
		);
	}

	// R-06: Idempotensi terhadap retry unggah foto saat sinyal terputus — kembalikan Evidence yang sudah tersimpan tanpa menulis file ganda
	if (clientEvidenceKey) {
		const existingByKey = await prisma.evidence.findUnique({
			where: { clientEvidenceKey }
		});
		if (existingByKey) {
			if (existingByKey.userId !== currentUser.id) {
				throw new AppError(
					'DUPLICATE_OPERATION',
					'Kunci bukti foto (clientEvidenceKey) sudah digunakan oleh pengguna lain.'
				);
			}
			if (
				existingByKey.purpose !== meta.purpose ||
				existingByKey.purgedAt ||
				existingByKey.purgePendingAt
			)
				throw new AppError('DUPLICATE_OPERATION', 'Kunci foto tidak bisa digunakan kembali.');
			const existingSigned = createEvidenceSignedUrl(existingByKey.id, existingByKey.imageKey);
			return {
				evidence: existingByKey,
				signedUrl: existingSigned.url,
				signedUrlExpiresAt: existingSigned.expiresAt,
				idempotentReplay: true
			};
		}
	}

	// Bagian 9.1 & 12: Validasi tipe JPEG (magic bytes) dan ukuran <= 5 MB
	validateJpegBuffer(fileBuffer, meta.mimeType);

	const takenAtDevice = new Date(meta.takenAtDevice);
	if (Number.isNaN(takenAtDevice.getTime())) {
		throw new AppError(
			'VALIDATION_ERROR',
			'Waktu pengambilan foto di perangkat (takenAtDevice) tidak valid.'
		);
	}

	let uploadedAtDevice: Date | null = null;
	if (meta.uploadedAtDevice) {
		const parsedUpload = new Date(meta.uploadedAtDevice);
		if (Number.isNaN(parsedUpload.getTime())) {
			throw new AppError(
				'VALIDATION_ERROR',
				'Waktu pengunggahan foto di perangkat (uploadedAtDevice) tidak valid.'
			);
		}
		uploadedAtDevice = parsedUpload;
	}

	const hasCoords =
		meta.gpsAvailable &&
		typeof meta.latitude === 'number' &&
		typeof meta.longitude === 'number' &&
		!Number.isNaN(meta.latitude) &&
		!Number.isNaN(meta.longitude);

	// BR-06: Bila GPS tidak tersedia, pengguna wajib memilih lokasi manual dari daftar Location
	if (!hasCoords && !meta.locationId) {
		throw new AppError(
			'VALIDATION_ERROR',
			'Saat GPS tidak tersedia, lokasi wajib dipilih secara manual dari daftar Lokasi Resmi (BR-06).',
			{ field: 'locationId' }
		);
	}

	let selectedLocation: {
		id: string;
		name: string;
		latitude: number | null;
		longitude: number | null;
		radiusM: number;
	} | null = null;

	if (meta.locationId) {
		const loc = await prisma.location.findUnique({ where: { id: meta.locationId } });
		if (!loc || !loc.isActive) {
			throw new AppError('VALIDATION_ERROR', 'Lokasi resmi tidak ditemukan atau tidak aktif.', {
				field: 'locationId'
			});
		}
		selectedLocation = loc;
	}

	const receivedAtServer = new Date();
	const riskContext = await loadUserEvidenceRiskContext(prisma, currentUser.id, {
		referenceTakenAt: takenAtDevice,
		referenceReceivedAt: receivedAtServer
	});

	const riskEvaluation = evaluateEvidenceRisk(
		{
			takenAtDevice,
			uploadedAtDevice,
			receivedAtServer,
			gpsAvailable: hasCoords,
			latitude: hasCoords ? meta.latitude : null,
			longitude: hasCoords ? meta.longitude : null,
			accuracyM: hasCoords ? (meta.accuracyM ?? null) : null,
			isMockLocation: meta.isMockLocation,
			location: selectedLocation
		},
		riskContext
	);

	// BR-07: Bila isMockLocation = true dan RISK_BLOCK_ON_MOCK aktif, blokir dan catat di AuditLog
	if (riskEvaluation.shouldBlock) {
		await writeAuditLog(prisma, {
			actorId: currentUser.id,
			action: 'EVIDENCE_MOCK_LOCATION_BLOCKED',
			entityType: 'Evidence',
			entityId: 'blocked',
			after: {
				purpose: meta.purpose,
				isMockLocation: true,
				riskLevel: riskEvaluation.riskLevel,
				riskReasons: riskEvaluation.riskReasons,
				latitude: meta.latitude ?? null,
				longitude: meta.longitude ?? null
			},
			ip: ip ?? null
		});

		throw new AppError(
			'MOCK_LOCATION_BLOCKED',
			'Lokasi palsu (mock location) terdeteksi. Transaksi diblokir sesuai kebijakan keamanan (BR-07).',
			{
				riskLevel: riskEvaluation.riskLevel,
				riskReasons: riskEvaluation.riskReasons
			}
		);
	}

	const contentSha256 = createHash('sha256').update(fileBuffer).digest('hex');
	const imageKey = generateEvidenceImageKey(meta.purpose);
	await savePrivateEvidenceFile(imageKey, fileBuffer);

	let created;
	try {
		created = await prisma.$transaction(async (tx) => {
			const evidence = await tx.evidence.create({
				data: {
					purpose: meta.purpose,
					imageKey,
					contentSha256,
					userId: currentUser.id,
					clientEvidenceKey,
					takenAtDevice,
					uploadedAtDevice,
					receivedAtServer,
					clockSkewSec: riskEvaluation.clockSkewSec,
					rawClockSkewSec: riskEvaluation.rawClockSkewSec,
					offlineDelaySec: riskEvaluation.offlineDelaySec,
					gpsAvailable: hasCoords,
					latitude: hasCoords ? meta.latitude : null,
					longitude: hasCoords ? meta.longitude : null,
					accuracyM: hasCoords ? (meta.accuracyM ?? null) : null,
					isMockLocation: meta.isMockLocation,
					locationId: selectedLocation?.id ?? null,
					locationNote: meta.locationNote ?? null,
					distanceToLocationM: riskEvaluation.distanceToLocationM,
					riskLevel: riskEvaluation.riskLevel,
					riskReasons: riskEvaluation.riskReasons
				}
			});

			await writeAuditLog(tx, {
				actorId: currentUser.id,
				action: 'EVIDENCE_UPLOADED',
				entityType: 'Evidence',
				entityId: evidence.id,
				after: {
					purpose: evidence.purpose,
					gpsAvailable: evidence.gpsAvailable,
					locationId: evidence.locationId,
					clockSkewSec: evidence.clockSkewSec,
					rawClockSkewSec: evidence.rawClockSkewSec,
					offlineDelaySec: evidence.offlineDelaySec,
					riskLevel: evidence.riskLevel,
					riskReasons: riskEvaluation.riskReasons
				},
				ip: ip ?? null
			});

			// Perbarui Session.lastSeenAt setelah konteks risiko dibaca dan bukti berhasil disimpan (#6)
			await tx.session.updateMany({
				where: {
					...(sessionId ? { id: sessionId } : { userId: currentUser.id }),
					revokedAt: null
				},
				data: {
					lastSeenAt: receivedAtServer
				}
			});

			return evidence;
		});
	} catch (err) {
		await deletePrivateEvidenceFile(imageKey);
		if (
			clientEvidenceKey &&
			err instanceof Prisma.PrismaClientKnownRequestError &&
			err.code === 'P2002'
		) {
			const raceExisting = await prisma.evidence.findUnique({
				where: { clientEvidenceKey }
			});
			if (
				raceExisting &&
				raceExisting.userId === currentUser.id &&
				raceExisting.purpose === meta.purpose &&
				!raceExisting.purgedAt &&
				!raceExisting.purgePendingAt
			) {
				const raceSigned = createEvidenceSignedUrl(raceExisting.id, raceExisting.imageKey);
				return {
					evidence: raceExisting,
					signedUrl: raceSigned.url,
					signedUrlExpiresAt: raceSigned.expiresAt,
					idempotentReplay: true
				};
			}
		}
		throw err;
	}

	const signedUrl = createEvidenceSignedUrl(created.id, created.imageKey);

	return {
		evidence: created,
		signedUrl: signedUrl.url,
		signedUrlExpiresAt: signedUrl.expiresAt,
		idempotentReplay: false
	};
}

export async function getEvidenceDetail(actor: PolicyUser | null | undefined, evidenceId: string) {
	assertCan(actor, 'asset:read');
	const currentUser = actor;

	const found = await prisma.evidence.findUnique({
		where: { id: evidenceId },
		include: {
			receiptTicket: { select: { id: true } },
			user: {
				select: { id: true, name: true, email: true, role: true }
			},
			location: true
		}
	});

	if (!found) {
		throw new AppError('NOT_FOUND', 'Data bukti foto tidak ditemukan.');
	}

	const { receiptTicket, ...evidence } = found;
	if (receiptTicket || evidence.purpose === 'MAINTENANCE') {
		assertCan(actor, 'maintenance:manage');
		if (evidence.purgedAt || evidence.purgePendingAt)
			throw new AppError('NOT_FOUND', 'Foto nota telah dihapus sesuai retensi BR-18.');
	}
	if (isStage2cEvidencePurpose(evidence.purpose)) {
		assertCan(actor, 'evidence2c:read', {
			purpose: evidence.purpose,
			uploaderId: evidence.userId
		});
		if (evidence.purgedAt || evidence.purgePendingAt) {
			throw new AppError(
				'NOT_FOUND',
				'Berkas fisik foto bukti telah dihapus sesuai kebijakan masa retensi (BR-18).'
			);
		}
	}
	if (currentUser.role === 'BORROWER' && evidence.userId !== currentUser.id) {
		throw new AppError('FORBIDDEN', 'Anda tidak memiliki akses ke bukti foto ini.');
	}
	if (evidence.purgedAt || evidence.purgePendingAt) {
		throw new AppError(
			'NOT_FOUND',
			'Berkas fisik foto bukti telah dihapus sesuai kebijakan masa retensi (BR-18).'
		);
	}

	const signedUrl = createEvidenceSignedUrl(evidence.id, evidence.imageKey);

	return {
		evidence,
		signedUrl: signedUrl.url,
		signedUrlExpiresAt: signedUrl.expiresAt
	};
}

/**
 * Memastikan foto bukti (Evidence) belum pernah digunakan pada LoanItem (pinjam/kembali),
 * Handover (serah terima), maupun tutup shift (SHIFT_CLOSED).
 */
async function verifyEvidenceNotReferencedInDb(tx: DbTx, evidenceIds: string[]): Promise<void> {
	const [
		usedInReceipt,
		usedInLoanItem,
		usedInHandover,
		usedInSupportTicket,
		usedInTicketFollowup,
		usedInCustodyEvent,
		usedInShiftCloseRows
	] = await Promise.all([
		tx.maintenanceTicket.findFirst({
			where: { receiptEvidenceId: { in: evidenceIds } },
			select: { receiptEvidenceId: true }
		}),
		tx.loanItem.findFirst({
			where: {
				OR: [
					{ checkoutEvidenceId: { in: evidenceIds } },
					{ returnEvidenceId: { in: evidenceIds } },
					{ damageEvidenceId: { in: evidenceIds } }
				]
			},
			select: {
				id: true,
				checkoutEvidenceId: true,
				returnEvidenceId: true,
				damageEvidenceId: true
			}
		}),
		tx.handover.findFirst({
			where: { evidenceId: { in: evidenceIds } },
			select: { id: true, evidenceId: true }
		}),
		tx.supportTicketEvidence.findFirst({
			where: { evidenceId: { in: evidenceIds } },
			select: { id: true, evidenceId: true }
		}),
		tx.ticketFollowup.findFirst({
			where: { evidenceId: { in: evidenceIds } },
			select: { id: true, evidenceId: true }
		}),
		tx.custodyEvent.findFirst({
			where: {
				OR: [{ evidenceId: { in: evidenceIds } }, { damageEvidenceId: { in: evidenceIds } }]
			},
			select: { id: true, evidenceId: true, damageEvidenceId: true }
		}),
		tx.$queryRaw<Array<{ id: string; evidenceId: string }>>`
			SELECT "id", ("after"->>'evidenceId') AS "evidenceId"
			FROM "AuditLog"
			WHERE "action" IN ('SHIFT_CLOSED', 'SHIFT_FORCE_CLOSED_BY_ADMIN')
			  AND ("after"->>'evidenceId') = ANY(${evidenceIds}::text[])
			LIMIT 1
		`
	]);

	const usedInShiftClose = usedInShiftCloseRows[0] ?? null;

	if (
		usedInReceipt ||
		usedInLoanItem ||
		usedInHandover ||
		usedInSupportTicket ||
		usedInTicketFollowup ||
		usedInCustodyEvent ||
		usedInShiftClose
	) {
		const duplicateId =
			usedInReceipt?.receiptEvidenceId ??
			usedInLoanItem?.checkoutEvidenceId ??
			usedInLoanItem?.returnEvidenceId ??
			usedInLoanItem?.damageEvidenceId ??
			usedInHandover?.evidenceId ??
			usedInSupportTicket?.evidenceId ??
			usedInTicketFollowup?.evidenceId ??
			usedInCustodyEvent?.evidenceId ??
			usedInCustodyEvent?.damageEvidenceId ??
			usedInShiftClose?.evidenceId ??
			evidenceIds[0];
		throw new AppError(
			'DUPLICATE_OPERATION',
			'Foto bukti (Evidence) ini sudah pernah digunakan dan tidak boleh dipakai ulang.',
			{ evidenceId: duplicateId }
		);
	}
}

export async function assertEvidenceNotUsed(tx: DbTx, evidenceIds: string[]): Promise<void> {
	if (evidenceIds.length === 0) return;

	// Kunci eksklusif berurutan (L4: evidenceId ASC) untuk mencegah balapan pemakaian ganda paralel di READ COMMITTED
	await lockEvidences(tx, evidenceIds);
	await verifyEvidenceNotReferencedInDb(tx, evidenceIds);
}

/**
 * Memvalidasi 3 aturan wajib pada kumpulan Evidence:
 * 1. Purpose cocok dengan aksi (CHECKOUT / RETURN / HANDOVER).
 * 2. Diunggah oleh pengguna yang sedang melakukan aksi (userId === actor.id).
 * 3. Tidak menggunakan lokasi palsu (MOCK_LOCATION, BR-07) saat RISK_BLOCK_ON_MOCK aktif.
 */
export function validateEvidenceOwnershipAndPurpose(params: {
	evidences: Array<{
		id: string;
		purpose: EvidencePurpose;
		userId: string | null;
		isMockLocation: boolean;
		riskLevel?: string;
	}>;
	actor: PolicyUser;
	expectedPurpose: EvidencePurpose;
	actionLabel: string;
}): void {
	const blockOnMock = (process.env.RISK_BLOCK_ON_MOCK ?? 'true').toLowerCase() !== 'false';

	for (const ev of params.evidences) {
		if (ev.purpose !== params.expectedPurpose) {
			throw new AppError(
				'VALIDATION_ERROR',
				`Foto bukti untuk ${params.actionLabel} wajib ber-purpose ${params.expectedPurpose} (diterima: ${ev.purpose}).`,
				{
					evidenceId: ev.id,
					expectedPurpose: params.expectedPurpose,
					actualPurpose: ev.purpose
				}
			);
		}

		if (ev.userId !== params.actor.id) {
			throw new AppError(
				'FORBIDDEN',
				`Foto bukti ${params.actionLabel} harus diunggah oleh pengguna yang sedang melakukan aksi.`,
				{ evidenceId: ev.id }
			);
		}

		if (ev.isMockLocation && blockOnMock) {
			throw new AppError(
				'MOCK_LOCATION_BLOCKED',
				`Bukti ${params.actionLabel} menggunakan lokasi palsu (mock location) dan diblokir sesuai kebijakan keamanan (BR-07).`,
				{
					evidenceId: ev.id,
					...(ev.riskLevel ? { riskLevel: ev.riskLevel } : {})
				}
			);
		}
	}
}

/**
 * Memuat Evidence dari database, memvalidasi purpose + kepemilikan + aturan MOCK_LOCATION,
 * serta memastikan Evidence belum pernah dipakai (sekali pakai).
 */
export async function validateAndAssertEvidenceUnused(
	tx: DbTx,
	params: {
		actor: PolicyUser;
		evidenceIds: string[];
		expectedPurpose: EvidencePurpose;
		actionLabel: string;
	}
): Promise<void> {
	if (params.evidenceIds.length === 0) return;

	await validateMultiPurposeEvidencesUnused(tx, {
		actor: params.actor,
		entries: params.evidenceIds.map((evidenceId) => ({
			evidenceId,
			expectedPurpose: params.expectedPurpose,
			actionLabel: params.actionLabel
		}))
	});
}

/**
 * Mengunci sekumpulan Evidence berbeda purpose sekaligus dalam urutan kanonis evidenceId ASC (L4),
 * memvalidasi masing-masing purpose + kepemilikan + aturan MOCK_LOCATION, serta memastikan sekali pakai.
 */
export async function validateMultiPurposeEvidencesUnused(
	tx: DbTx,
	params: {
		actor: PolicyUser;
		entries: Array<{
			evidenceId: string;
			expectedPurpose: EvidencePurpose;
			actionLabel: string;
		}>;
	}
): Promise<void> {
	if (params.entries.length === 0) return;

	const allIds: string[] = [];
	const seen = new Set<string>();
	for (const entry of params.entries) {
		const trimmed = entry.evidenceId.trim();
		if (seen.has(trimmed)) {
			throw new AppError(
				'DUPLICATE_OPERATION',
				'Satu foto bukti (Evidence) hanya boleh dipakai sekali dan tidak boleh dipakai ganda dalam satu transaksi.',
				{ evidenceId: trimmed }
			);
		}
		seen.add(trimmed);
		allIds.push(trimmed);
	}

	// Kunci seluruh evidenceId ASC sekaligus (L4) agar bebas pelanggaran urutan lock L0->L5
	await lockEvidences(tx, allIds);

	const evidences = await tx.evidence.findMany({
		where: { id: { in: allIds } }
	});
	const evMap = new Map(evidences.map((ev) => [ev.id, ev]));

	for (const entry of params.entries) {
		const ev = evMap.get(entry.evidenceId.trim());
		if (!ev || ev.purgedAt || ev.purgePendingAt) {
			throw new AppError(
				'EVIDENCE_REQUIRED',
				`Data foto bukti ${entry.actionLabel} tidak ditemukan atau telah dihapus sesuai retensi.`,
				{ evidenceId: entry.evidenceId }
			);
		}
		validateEvidenceOwnershipAndPurpose({
			evidences: [ev],
			actor: params.actor,
			expectedPurpose: entry.expectedPurpose,
			actionLabel: entry.actionLabel
		});
	}

	await verifyEvidenceNotReferencedInDb(tx, allIds);
}
