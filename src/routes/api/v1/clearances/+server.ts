import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { listClearances, openClearance } from '$lib/server/services/clearanceService';
import { toErrorResponse, AppError } from '$lib/shared/errors';
import { assertCan } from '$lib/server/policy';
import { getSafeClientIp } from '$lib/server/http/clientIp';
const headers = { 'cache-control': 'private, no-store' };
export const GET: RequestHandler = async (event) => {
	try {
		return json(
			await listClearances(event.locals.user, Object.fromEntries(event.url.searchParams)),
			{ headers }
		);
	} catch (e) {
		return toErrorResponse(e);
	}
};
export const POST: RequestHandler = async (event) => {
	try {
		assertCan(event.locals.user, 'clearance:open');
		const body = await event.request.json().catch(() => {
			throw new AppError('VALIDATION_ERROR', 'JSON tidak valid.');
		});
		const result = await openClearance(event.locals.user, body, getSafeClientIp(event));
		return json(result, { headers, status: result.idempotentReplay ? 200 : 201 });
	} catch (e) {
		return toErrorResponse(e);
	}
};
