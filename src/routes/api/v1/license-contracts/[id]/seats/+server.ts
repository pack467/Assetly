import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { assertCan } from '$lib/server/policy';
import { listSeats, assignSeat } from '$lib/server/services/licenseService';
import { toErrorResponse, AppError } from '$lib/shared/errors';
import { getSafeClientIp } from '$lib/server/http/clientIp';
export const GET: RequestHandler = async (event) => {
	try {
		const actor = event.locals.user;
		assertCan(actor, 'license:read');

		const result = await listSeats(
			actor,
			event.params.id,
			Object.fromEntries(event.url.searchParams)
		);
		return json(result, { headers: { 'cache-control': 'private, no-store' } });
	} catch (e) {
		return toErrorResponse(e);
	}
};
export const POST: RequestHandler = async (event) => {
	try {
		const actor = event.locals.user;
		assertCan(actor, 'license:assign');
		const body = await event.request.json().catch(() => {
			throw new AppError('VALIDATION_ERROR', 'JSON tidak valid.');
		});
		const result = await assignSeat(actor, event.params.id, body, getSafeClientIp(event));
		return json(result, {
			status: result.idempotentReplay ? 200 : 201,
			headers: { 'cache-control': 'private, no-store' }
		});
	} catch (e) {
		return toErrorResponse(e);
	}
};
