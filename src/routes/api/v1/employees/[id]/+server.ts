import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { getEmployeeDetail, updateEmployeeProfile } from '$lib/server/services/employeeService';
import { toErrorResponse } from '$lib/shared/errors';

export const GET: RequestHandler = async (event) => {
	try {
		const result = await getEmployeeDetail(event.locals.user, event.params.id);
		return json(result, {
			headers: { 'cache-control': 'private, no-store' }
		});
	} catch (err) {
		return toErrorResponse(err);
	}
};

export const PATCH: RequestHandler = async (event) => {
	try {
		const body = await event.request.json();
		const ip = getSafeClientIp(event);
		const result = await updateEmployeeProfile(event.locals.user, event.params.id, body, ip);
		return json(result, {
			headers: { 'cache-control': 'private, no-store' }
		});
	} catch (err) {
		return toErrorResponse(err);
	}
};
