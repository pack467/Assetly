import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { toErrorResponse } from '$lib/shared/errors';
import { listMaster, saveMaster } from '$lib/server/services/cmdbService';
import { getSafeClientIp } from '$lib/server/http/clientIp';
export const GET: RequestHandler = async (event) => {
	try {
		return json(
			await listMaster(event.locals.user, 'department', Object.fromEntries(event.url.searchParams)),
			{ status: 200, headers: { 'Cache-Control': 'private, no-store' } }
		);
	} catch (error) {
		return toErrorResponse(error);
	}
};
export const POST: RequestHandler = async (event) => {
	try {
		return json(
			await saveMaster(
				event.locals.user,
				'department',
				await event.request.json(),
				getSafeClientIp(event)
			),
			{ status: 201, headers: { 'Cache-Control': 'private, no-store' } }
		);
	} catch (error) {
		return toErrorResponse(error);
	}
};
