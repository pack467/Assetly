import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { mapLoanSingleResponseDto } from '$lib/server/dto';
import { approveLoan } from '$lib/server/services/loanService';
import { toErrorResponse } from '$lib/shared/errors';

export const POST: RequestHandler = async (event) => {
	try {
		const ip = getSafeClientIp(event);
		const result = await approveLoan(event.locals.user, event.params.id, ip);
		return json(mapLoanSingleResponseDto(event.locals.user, result));
	} catch (err) {
		return toErrorResponse(err);
	}
};
