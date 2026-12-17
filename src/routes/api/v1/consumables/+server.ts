import type { RequestHandler } from './$types';
import { json } from '@sveltejs/kit';
import { toErrorResponse } from '$lib/shared/errors';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { listConsumables, saveConsumable } from '$lib/server/services/consumableService';
export const GET: RequestHandler = async (event) => {
	try {
		return json(
			await listConsumables(event.locals.user, Object.fromEntries(event.url.searchParams)),
			{ headers: { 'cache-control': 'private, no-store' } }
		);
	} catch (e) {
		return toErrorResponse(e);
	}
};
export const POST: RequestHandler = async (event) => {
	try {
		return json(
			await saveConsumable(
				event.locals.user,
				null,
				await event.request.json(),
				getSafeClientIp(event)
			),
			{ headers: { 'cache-control': 'private, no-store' } }
		);
	} catch (e) {
		return toErrorResponse(e);
	}
};
