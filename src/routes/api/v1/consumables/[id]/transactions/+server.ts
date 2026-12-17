import type { RequestHandler } from './$types';
import { json } from '@sveltejs/kit';
import { toErrorResponse } from '$lib/shared/errors';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { listTransactions, postStock } from '$lib/server/services/consumableService';
export const GET: RequestHandler = async (event) => {
	try {
		return json(
			await listTransactions(
				event.locals.user,
				event.params.id,
				Object.fromEntries(event.url.searchParams)
			),
			{ headers: { 'cache-control': 'private, no-store' } }
		);
	} catch (e) {
		return toErrorResponse(e);
	}
};
export const POST: RequestHandler = async (event) => {
	try {
		return json(
			await postStock(
				event.locals.user,
				event.params.id,
				await event.request.json(),
				false,
				getSafeClientIp(event)
			),
			{ headers: { 'cache-control': 'private, no-store' } }
		);
	} catch (e) {
		return toErrorResponse(e);
	}
};
