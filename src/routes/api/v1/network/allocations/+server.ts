import type { RequestHandler } from './$types';
import { json } from '@sveltejs/kit';
import { toErrorResponse } from '$lib/shared/errors';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { listAllocations, saveAllocation } from '$lib/server/services/ipamService';
export const GET: RequestHandler = async (event) => {
	try {
		return json(
			await listAllocations(event.locals.user, Object.fromEntries(event.url.searchParams)),
			{ headers: { 'cache-control': 'private, no-store' } }
		);
	} catch (e) {
		return toErrorResponse(e);
	}
};
export const POST: RequestHandler = async (event) => {
	try {
		return json(
			await saveAllocation(
				event.locals.user,
				null,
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
