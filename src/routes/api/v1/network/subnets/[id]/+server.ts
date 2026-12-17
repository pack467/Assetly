import type { RequestHandler } from './$types';
import { json } from '@sveltejs/kit';
import { toErrorResponse } from '$lib/shared/errors';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { saveSubnet } from '$lib/server/services/ipamService';
export const PATCH: RequestHandler = async (event) => {
	try {
		return json(
			await saveSubnet(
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
