import type { RequestHandler } from './$types';
import { json } from '@sveltejs/kit';
import { toErrorResponse } from '$lib/shared/errors';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { postStock } from '$lib/server/services/consumableService';
export const POST: RequestHandler = async (event) => {
	try {
		return json(
			await postStock(
				event.locals.user,
				event.params.id,
				await event.request.json(),
				true,
				getSafeClientIp(event)
			),
			{ headers: { 'cache-control': 'private, no-store' } }
		);
	} catch (e) {
		return toErrorResponse(e);
	}
};
