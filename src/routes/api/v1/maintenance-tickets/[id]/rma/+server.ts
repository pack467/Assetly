import type { RequestHandler } from './$types';
import { json } from '@sveltejs/kit';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { getRma, updateRma } from '$lib/server/services/rmaService';
import { toErrorResponse } from '$lib/shared/errors';
export const GET: RequestHandler = async (event) => {
	try {
		const result = await getRma(event.locals.user, event.params.id);
		return json(result, { headers: { 'cache-control': 'private, no-store' } });
	} catch (err) {
		return toErrorResponse(err);
	}
};
export const PATCH: RequestHandler = async (event) => {
	try {
		const result = await updateRma(
			event.locals.user,
			event.params.id,
			await event.request.json(),
			getSafeClientIp(event)
		);
		return json(result, { headers: { 'cache-control': 'private, no-store' } });
	} catch (err) {
		return toErrorResponse(err);
	}
};
