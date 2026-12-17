import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { handoffCustodyServiceOut } from '$lib/server/services/custodyService';
import { toErrorResponse } from '$lib/shared/errors';

export const POST: RequestHandler = async (event) => {
	try {
		const body = await event.request.json();
		const ip = getSafeClientIp(event);
		const result = await handoffCustodyServiceOut(event.locals.user, event.params.id, body, ip);
		return json(result, {
			status: 200,
			headers: { 'cache-control': 'private, no-store' }
		});
	} catch (err) {
		return toErrorResponse(err);
	}
};
