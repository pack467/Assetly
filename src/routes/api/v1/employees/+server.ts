import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { listEmployees } from '$lib/server/services/employeeService';
import { toErrorResponse } from '$lib/shared/errors';

export const GET: RequestHandler = async (event) => {
	try {
		const rawQuery = Object.fromEntries(event.url.searchParams.entries());
		const result = await listEmployees(event.locals.user, rawQuery);
		return json(result, {
			headers: { 'cache-control': 'private, no-store' }
		});
	} catch (err) {
		return toErrorResponse(err);
	}
};
