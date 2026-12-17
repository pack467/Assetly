import type { RequestHandler } from './$types';
import { json } from '@sveltejs/kit';
import { toErrorResponse } from '$lib/shared/errors';
import { freeIps } from '$lib/server/services/ipamService';
export const GET: RequestHandler = async (event) => {
	try {
		return json(
			await freeIps(event.locals.user, event.params.id, Object.fromEntries(event.url.searchParams)),
			{ headers: { 'cache-control': 'private, no-store' } }
		);
	} catch (e) {
		return toErrorResponse(e);
	}
};
