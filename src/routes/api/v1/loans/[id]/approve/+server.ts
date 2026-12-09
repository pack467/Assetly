import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { approveLoan } from '$lib/server/services/loanService';
import { toErrorResponse } from '$lib/shared/errors';

export const POST: RequestHandler = async (event) => {
	try {
		const ip = getSafeClientIp(event);
		const result = await approveLoan(event.locals.user, event.params.id, ip);
		return json(result);
	} catch (err) {
		return toErrorResponse(err);
	}
};
