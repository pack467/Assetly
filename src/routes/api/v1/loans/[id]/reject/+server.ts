import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { mapLoanSingleResponseDto } from '$lib/server/dto';
import { rejectLoan } from '$lib/server/services/loanService';
import { rejectLoanSchema } from '$lib/shared/schemas/loan';
import { toErrorResponse } from '$lib/shared/errors';

export const POST: RequestHandler = async (event) => {
	try {
		const body = await event.request.json();
		const parsed = rejectLoanSchema.parse(body);
		const ip = getSafeClientIp(event);
		const result = await rejectLoan(event.locals.user, event.params.id, parsed.reason, ip);
		return json(mapLoanSingleResponseDto(event.locals.user, result));
	} catch (err) {
		return toErrorResponse(err);
	}
};
