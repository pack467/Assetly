import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { mapLoanSingleResponseDto } from '$lib/server/dto';
import { cancelLoan } from '$lib/server/services/loanService';
import { cancelLoanSchema } from '$lib/shared/schemas/loan';
import { AppError, toErrorResponse } from '$lib/shared/errors';

export const POST: RequestHandler = async (event) => {
	try {
		const rawText = await event.request.text();
		let rawBody: unknown = {};
		if (rawText.trim().length > 0) {
			try {
				rawBody = JSON.parse(rawText);
			} catch {
				throw new AppError('VALIDATION_ERROR', 'Format JSON body permintaan tidak valid.');
			}
		}

		const parsed = cancelLoanSchema.parse(rawBody ?? {});
		const ip = getSafeClientIp(event);
		const result = await cancelLoan(event.locals.user, event.params.id, parsed.reason ?? null, ip);
		return json(mapLoanSingleResponseDto(event.locals.user, result));
	} catch (err) {
		return toErrorResponse(err);
	}
};
