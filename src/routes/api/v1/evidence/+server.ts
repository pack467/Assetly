import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { mapEvidenceResponseDto } from '$lib/server/dto';
import { assertCan } from '$lib/server/policy';
import { isStage2cEvidencePurpose, uploadEvidence } from '$lib/server/services/evidenceService';
import { MAX_EVIDENCE_BYTES } from '$lib/server/storage';
import { MAX_EVIDENCE_BASE64_CHARS, uploadEvidenceMetaSchema } from '$lib/shared/schemas/loan';
import { AppError, toErrorResponse } from '$lib/shared/errors';

const MAX_TRANSPORT_BODY_BYTES = 8 * 1024 * 1024; // 8 MB batas amplop multipart / base64 JSON

export const POST: RequestHandler = async (event) => {
	try {
		// Tolak permintaan tidak terautentikasi SEBELUM body multipart / JSON dibaca ke memori
		assertCan(event.locals.user, 'asset:read');

		const rawContentLength = event.request.headers.get('content-length');
		if (rawContentLength !== null && rawContentLength.trim() !== '') {
			const contentLength = Number(rawContentLength);
			if (Number.isFinite(contentLength) && contentLength > MAX_TRANSPORT_BODY_BYTES) {
				throw new AppError(
					'VALIDATION_ERROR',
					'Ukuran permintaan unggah foto melebihi batas maksimum yang diizinkan.',
					{ maxBytes: MAX_EVIDENCE_BYTES, contentLength },
					413
				);
			}
		}

		const contentType = (event.request.headers.get('content-type') || '').toLowerCase();
		const ip = getSafeClientIp(event);

		if (contentType.includes('multipart/form-data')) {
			const formData = await event.request.formData();
			const filePart = formData.get('file') ?? formData.get('photo') ?? formData.get('image');
			if (!(filePart instanceof File)) {
				throw new AppError('VALIDATION_ERROR', 'Berkas foto (field "file") wajib diunggah.');
			}

			if (filePart.size > MAX_EVIDENCE_BYTES) {
				throw new AppError(
					'VALIDATION_ERROR',
					`Ukuran foto bukti melebihi batas maksimum 5 MB (${filePart.size} byte).`,
					{ maxBytes: MAX_EVIDENCE_BYTES, receivedBytes: filePart.size },
					413
				);
			}

			const arrayBuf = await filePart.arrayBuffer();
			const fileBuffer = Buffer.from(arrayBuf);

			const rawGps = formData.get('gpsAvailable');
			const rawMock = formData.get('isMockLocation');
			const rawLat = formData.get('latitude');
			const rawLng = formData.get('longitude');
			const rawAcc = formData.get('accuracyM');

			const rawPurpose = String(formData.get('purpose') ?? '');
			const requiresExplicitCamera =
				rawPurpose === 'MAINTENANCE' || isStage2cEvidencePurpose(rawPurpose);
			const meta = uploadEvidenceMetaSchema.parse({
				purpose: formData.get('purpose'),
				captureSource: formData.get('captureSource') ?? (requiresExplicitCamera ? '' : 'CAMERA'),
				takenAtDevice: formData.get('takenAtDevice'),
				uploadedAtDevice: (formData.get('uploadedAtDevice') as string) || null,
				gpsAvailable: rawGps === 'true' || rawGps === '1',
				latitude: rawLat !== null && String(rawLat).trim() !== '' ? Number(rawLat) : null,
				longitude: rawLng !== null && String(rawLng).trim() !== '' ? Number(rawLng) : null,
				accuracyM: rawAcc !== null && String(rawAcc).trim() !== '' ? Number(rawAcc) : null,
				isMockLocation: rawMock === 'true' || rawMock === '1',
				locationId: (formData.get('locationId') as string) || null,
				locationNote: (formData.get('locationNote') as string) || null,
				clientEvidenceKey: (formData.get('clientEvidenceKey') as string) || null,
				mimeType: filePart.type || 'image/jpeg'
			});

			const result = await uploadEvidence(
				event.locals.user,
				{ meta, fileBuffer },
				ip,
				event.locals.sessionId
			);
			return json(mapEvidenceResponseDto(event.locals.user, result), {
				status: result.idempotentReplay ? 200 : 201
			});
		}

		const body = await event.request.json();
		if (
			typeof body === 'object' &&
			body !== null &&
			typeof (body as { imageBase64?: unknown }).imageBase64 === 'string' &&
			(body as { imageBase64: string }).imageBase64.length > MAX_EVIDENCE_BASE64_CHARS
		) {
			throw new AppError(
				'VALIDATION_ERROR',
				'Ukuran foto bukti melebihi batas maksimum 5 MB.',
				{ maxBytes: MAX_EVIDENCE_BYTES },
				413
			);
		}

		if (
			(body?.purpose === 'MAINTENANCE' || isStage2cEvidencePurpose(body?.purpose)) &&
			!body.captureSource
		)
			throw new AppError(
				'VALIDATION_ERROR',
				'Foto bukti wajib menyertakan captureSource CAMERA dari kamera aplikasi (BR-04).'
			);
		const meta = uploadEvidenceMetaSchema.parse(body);
		if (!meta.imageBase64) {
			throw new AppError(
				'VALIDATION_ERROR',
				'Data foto (imageBase64 atau multipart file) wajib disertakan.'
			);
		}

		const cleanedBase64 = meta.imageBase64.replace(/^data:image\/\w+;base64,/, '');
		const fileBuffer = Buffer.from(cleanedBase64, 'base64');

		const result = await uploadEvidence(
			event.locals.user,
			{ meta, fileBuffer },
			ip,
			event.locals.sessionId
		);
		return json(mapEvidenceResponseDto(event.locals.user, result), {
			status: result.idempotentReplay ? 200 : 201
		});
	} catch (err) {
		return toErrorResponse(err);
	}
};
