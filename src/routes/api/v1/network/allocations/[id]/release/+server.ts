import type { RequestHandler } from './$types';
import { json } from '@sveltejs/kit';
import { toErrorResponse } from '$lib/shared/errors';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { saveAllocation } from '$lib/server/services/ipamService';
export const POST: RequestHandler = async (event) => {
	try {
		return json(
			await saveAllocation(event.locals.user, event.params.id, null, true, getSafeClientIp(event)),
			{ headers: { 'cache-control': 'private, no-store' } }
		);
	} catch (e) {
		return toErrorResponse(e);
	}
};
