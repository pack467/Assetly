import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { toErrorResponse } from '$lib/shared/errors';
import { listWarranties } from '$lib/server/services/cmdbService';
export const GET: RequestHandler = async (event) => {
	try {
		return json(
			await listWarranties(event.locals.user, Object.fromEntries(event.url.searchParams)),
			{ status: 200, headers: { 'Cache-Control': 'private, no-store' } }
		);
	} catch (error) {
		return toErrorResponse(error);
	}
};
