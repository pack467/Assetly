import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { toErrorResponse } from '$lib/shared/errors';
import { readMaster, saveMaster } from '$lib/server/services/cmdbService';
import { getSafeClientIp } from '$lib/server/http/clientIp';
export const GET: RequestHandler = async (event) => {
	try {
		return json(await readMaster(event.locals.user, 'department', event.params.id), {
			status: 200,
			headers: { 'Cache-Control': 'private, no-store' }
		});
	} catch (error) {
		return toErrorResponse(error);
	}
};
export const PATCH: RequestHandler = async (event) => {
	try {
		return json(
			await saveMaster(
				event.locals.user,
				'department',
				await event.request.json(),
				getSafeClientIp(event),
				event.params.id
			),
			{ status: 200, headers: { 'Cache-Control': 'private, no-store' } }
		);
	} catch (error) {
		return toErrorResponse(error);
	}
};
