import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import {
	assertAndConsumeQuickReportGetRateLimit,
	assertAndConsumeQuickReportPostRateLimit
} from '$lib/server/http/publicRateLimit';
import {
	getQuickReportContextByToken,
	submitQuickReportByToken
} from '$lib/server/services/quickReportService';
import { MAX_EVIDENCE_BYTES } from '$lib/server/storage';
import { AppError, toErrorResponse } from '$lib/shared/errors';
import { submitQuickReportSchema } from '$lib/shared/schemas/helpdesk';
import { MAX_EVIDENCE_BASE64_CHARS } from '$lib/shared/schemas/loan';

const MAX_TRANSPORT_BODY_BYTES = 8 * 1024 * 1024; // 8 MB batas amplop multipart / base64 JSON

function attachRetryAfterIfRateLimited(err: unknown, resp: Response): Response {
	if (
		err instanceof AppError &&
		err.code === 'RATE_LIMITED' &&
		typeof err.details?.retryAfterSec === 'number'
	) {
		resp.headers.set('retry-after', String(err.details.retryAfterSec));
	}
	resp.headers.set('cache-control', 'no-store');
	return resp;
}

export const GET: RequestHandler = async (event) => {
	try {
		const ip = getSafeClientIp(event);
		assertAndConsumeQuickReportGetRateLimit(ip);

		const result = await getQuickReportContextByToken(event.params.token);
		return json(result, {
			headers: {
				'cache-control': 'no-store'
			}
		});
	} catch (err) {
		return attachRetryAfterIfRateLimited(err, toErrorResponse(err));
	}
};

export const POST: RequestHandler = async (event) => {
	try {
		const ip = getSafeClientIp(event);
		// Batasi laju per IP+token dan per IP SEBELUM body request dibaca ke memori
		assertAndConsumeQuickReportPostRateLimit(ip, event.params.token);

		const rawContentLength = event.request.headers.get('content-length');
		if (rawContentLength !== null && rawContentLength.trim() !== '') {
			const contentLength = Number(rawContentLength);
			if (Number.isFinite(contentLength) && contentLength > MAX_TRANSPORT_BODY_BYTES) {
				throw new AppError(
					'VALIDATION_ERROR',
					'Ukuran laporan beserta foto melebihi batas maksimum yang diizinkan.',
					{ maxBytes: MAX_EVIDENCE_BYTES, contentLength },
					413
				);
			}
		}

		const contentType = (event.request.headers.get('content-type') || '').toLowerCase();

		if (contentType.includes('multipart/form-data')) {
			const formData = await event.request.formData();
			const filePart = formData.get('file') ?? formData.get('photo') ?? formData.get('image');

			let fileBuffer: Buffer | null = null;
			let mimeType = 'image/jpeg';

			if (filePart instanceof File && filePart.size > 0) {
				if (filePart.size > MAX_EVIDENCE_BYTES) {
					throw new AppError(
						'VALIDATION_ERROR',
						`Ukuran foto melebihi batas maksimum 5 MB (${filePart.size} byte).`,
						{ maxBytes: MAX_EVIDENCE_BYTES, receivedBytes: filePart.size },
						413
					);
				}
				fileBuffer = Buffer.from(await filePart.arrayBuffer());
				mimeType = filePart.type || 'image/jpeg';
			}

			const parsed = submitQuickReportSchema.parse({
				guestReporterName: formData.get('guestReporterName') ?? '',
				guestReporterNik: (formData.get('guestReporterNik') as string) || null,
				guestReporterContact: (formData.get('guestReporterContact') as string) || null,
				categoryId: formData.get('categoryId') ?? '',
				type: (formData.get('type') as string) || undefined,
				title: formData.get('title') ?? '',
				description: formData.get('description') ?? ''
			});

			const result = await submitQuickReportByToken(event.params.token, parsed, {
				fileBuffer,
				mimeType,
				ip
			});
			return json(result, {
				status: 201,
				headers: {
					'cache-control': 'no-store'
				}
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
				'Ukuran foto melebihi batas maksimum 5 MB.',
				{ maxBytes: MAX_EVIDENCE_BYTES },
				413
			);
		}

		const parsed = submitQuickReportSchema.parse(body);
		let fileBuffer: Buffer | null = null;
		if (parsed.imageBase64) {
			const cleanedBase64 = parsed.imageBase64.replace(/^data:image\/\w+;base64,/, '');
			fileBuffer = Buffer.from(cleanedBase64, 'base64');
		}

		const result = await submitQuickReportByToken(event.params.token, parsed, {
			fileBuffer,
			mimeType: parsed.mimeType ?? 'image/jpeg',
			ip
		});
		return json(result, {
			status: 201,
			headers: {
				'cache-control': 'no-store'
			}
		});
	} catch (err) {
		return attachRetryAfterIfRateLimited(err, toErrorResponse(err));
	}
};
