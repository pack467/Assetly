import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getClearance } from '$lib/server/services/clearanceService';
import { toErrorResponse } from '$lib/shared/errors';

const headers = { 'cache-control': 'private, no-store' };
export const GET: RequestHandler = async (event) => {
	try {
		return json(await getClearance(event.locals.user, event.params.id), { headers });
	} catch (e) {
		return toErrorResponse(e);
	}
};
