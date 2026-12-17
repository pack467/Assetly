import { assertCan } from '$lib/server/policy';
import { isStage2cEvidencePurpose } from '$lib/server/services/evidenceService';
import type { RequestHandler } from './$types';
import { prisma } from '$lib/server/db';
import { readPrivateEvidenceFile, verifyEvidenceSignedUrl } from '$lib/server/storage';
import { AppError, toErrorResponse } from '$lib/shared/errors';

export const GET: RequestHandler = async (event) => {
	try {
		const evidence = await prisma.evidence.findUnique({
			where: { id: event.params.id },
			select: {
				id: true,
				userId: true,
				receiptTicket: { select: { id: true } },
				purpose: true,
				imageKey: true,
				purgePendingAt: true,
				purgedAt: true
			}
		});

		if (!evidence) {
			throw new AppError('NOT_FOUND', 'Bukti foto tidak ditemukan.');
		}

		const privateReceipt = !!evidence.receiptTicket || evidence.purpose === 'MAINTENANCE';
		const is2cEvidence = isStage2cEvidencePurpose(evidence.purpose);
		if (privateReceipt) assertCan(event.locals.user, 'maintenance:manage');
		if (is2cEvidence) {
			assertCan(event.locals.user, 'evidence2c:read', {
				purpose: evidence.purpose,
				uploaderId: evidence.userId
			});
		}
		if (evidence.purgedAt || evidence.purgePendingAt) {
			throw new AppError(
				'NOT_FOUND',
				'Berkas fisik foto bukti telah dihapus sesuai kebijakan masa retensi (BR-18); metadata riwayat tetap tersimpan.'
			);
		}

		const expiresParam = event.url.searchParams.get('expires');
		const sigParam = event.url.searchParams.get('sig');

		const validSignature = verifyEvidenceSignedUrl({
			evidenceId: evidence.id,
			imageKey: evidence.imageKey,
			expiresParam,
			sigParam
		});

		if (!validSignature) {
			throw new AppError(
				'FORBIDDEN',
				'Akses foto ditolak: signed URL tidak valid atau telah kedaluwarsa (Bagian 12).'
			);
		}

		const buffer = await readPrivateEvidenceFile(evidence.imageKey);

		return new Response(new Uint8Array(buffer), {
			status: 200,
			headers: {
				'content-type': 'image/jpeg',
				'cache-control':
					privateReceipt || is2cEvidence ? 'private, no-store' : 'private, max-age=300',
				'x-content-type-options': 'nosniff'
			}
		});
	} catch (err) {
		return toErrorResponse(err);
	}
};
