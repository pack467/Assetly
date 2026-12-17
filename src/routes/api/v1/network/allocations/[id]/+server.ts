import type { RequestHandler } from './$types';
import { json } from '@sveltejs/kit';
import { toErrorResponse } from '$lib/shared/errors';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { getAllocation, saveAllocation } from '$lib/server/services/ipamService';
export const GET: RequestHandler = async (event) => {
	try {
		return json(await getAllocation(event.locals.user, event.params.id), {
			headers: { 'cache-control': 'private, no-store' }
		});
	} catch (e) {
		return toErrorResponse(e);
	}
};
export const PATCH: RequestHandler = async (event) => {
	try {
		return json(
			await saveAllocation(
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
