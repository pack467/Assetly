import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { toErrorResponse } from '$lib/shared/errors';
import { listMaster } from '$lib/server/services/cmdbService';
export const GET: RequestHandler = async (event) => {
	try {
		return json(
			await listMaster(
				event.locals.user,
				'department',
				Object.fromEntries(event.url.searchParams),
				true
			),
			{ status: 200, headers: { 'Cache-Control': 'private, no-store' } }
		);
	} catch (error) {
		return toErrorResponse(error);
	}
};
