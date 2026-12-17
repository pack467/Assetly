import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { toErrorResponse } from '$lib/shared/errors';
import { getProfile, patchProfile } from '$lib/server/services/cmdbService';
import { getSafeClientIp } from '$lib/server/http/clientIp';
export const GET: RequestHandler = async (event) => {
	try {
		return json(
			await getProfile(
				event.locals.user,
				event.params.id,
				event.url.searchParams.get('view') === 'technical'
			),
			{
				status: 200,
				headers: { 'Cache-Control': 'private, no-store' }
			}
		);
	} catch (error) {
		return toErrorResponse(error);
	}
};
export const PATCH: RequestHandler = async (event) => {
	try {
		return json(
			await patchProfile(
				event.locals.user,
				event.params.id,
				await event.request.json(),
				getSafeClientIp(event)
			),
			{ status: 200, headers: { 'Cache-Control': 'private, no-store' } }
		);
	} catch (error) {
		return toErrorResponse(error);
	}
};
