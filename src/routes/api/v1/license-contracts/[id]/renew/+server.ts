import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { assertCan } from '$lib/server/policy';
import { renewContract } from '$lib/server/services/licenseService';
import { toErrorResponse, AppError } from '$lib/shared/errors';
import { getSafeClientIp } from '$lib/server/http/clientIp';
export const POST: RequestHandler = async (event) => {
	try {
		const actor = event.locals.user;
		assertCan(actor, 'license:manage');
		const body = await event.request.json().catch(() => {
			throw new AppError('VALIDATION_ERROR', 'JSON tidak valid.');
		});
		const result = await renewContract(actor, event.params.id, body, getSafeClientIp(event));
		return json(result, { headers: { 'cache-control': 'private, no-store' } });
	} catch (e) {
		return toErrorResponse(e);
	}
};
