import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { listAccountAccesses, grantAccountAccess } from '$lib/server/services/accountAccessService';
import { toErrorResponse, AppError } from '$lib/shared/errors';
import { assertCan } from '$lib/server/policy';
import { getSafeClientIp } from '$lib/server/http/clientIp';
const headers = { 'cache-control': 'private, no-store' };
export const GET: RequestHandler = async (event) => {
	try {
		return json(await listAccountAccesses(event.locals.user, event.params.id), { headers });
	} catch (e) {
		return toErrorResponse(e);
	}
};
export const POST: RequestHandler = async (event) => {
	try {
		assertCan(event.locals.user, 'account:grant');
		const body = await event.request.json().catch(() => {
			throw new AppError('VALIDATION_ERROR', 'JSON tidak valid.');
		});
		const result = await grantAccountAccess(
			event.locals.user,
			event.params.id,
			body,
			getSafeClientIp(event)
		);
		return json(result, { headers, status: result.idempotentReplay ? 200 : 201 });
	} catch (e) {
		return toErrorResponse(e);
	}
};
