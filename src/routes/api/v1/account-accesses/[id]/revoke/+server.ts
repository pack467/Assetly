import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { revokeAccountAccess } from '$lib/server/services/accountAccessService';
import { toErrorResponse, AppError } from '$lib/shared/errors';
import { assertCan } from '$lib/server/policy';
import { getSafeClientIp } from '$lib/server/http/clientIp';
const headers = { 'cache-control': 'private, no-store' };

export const POST: RequestHandler = async (event) => {
	try {
		assertCan(event.locals.user, 'account:revoke');
		const body = await event.request.json().catch(() => {
			throw new AppError('VALIDATION_ERROR', 'JSON tidak valid.');
		});
		const result = await revokeAccountAccess(
			event.locals.user,
			event.params.id,
			body,
			getSafeClientIp(event)
		);
		return json(result, { headers });
	} catch (e) {
		return toErrorResponse(e);
	}
};
