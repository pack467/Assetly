import type { RequestHandler } from './$types';
import { json } from '@sveltejs/kit';
import { toErrorResponse } from '$lib/shared/errors';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { getConsumable, saveConsumable } from '$lib/server/services/consumableService';
export const GET: RequestHandler = async (event) => {
	try {
		return json(await getConsumable(event.locals.user, event.params.id), {
			headers: { 'cache-control': 'private, no-store' }
		});
	} catch (e) {
		return toErrorResponse(e);
	}
};
export const PATCH: RequestHandler = async (event) => {
	try {
		return json(
			await saveConsumable(
				event.locals.user,
				event.params.id,
				await event.request.json(),
				getSafeClientIp(event)
			),
			{ headers: { 'cache-control': 'private, no-store' } }
		);
	} catch (e) {
		return toErrorResponse(e);
	}
};
