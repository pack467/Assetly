import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { issueAssetAssignment, listAssetAssignments } from '$lib/server/services/custodyService';
import { toErrorResponse } from '$lib/shared/errors';

export const GET: RequestHandler = async (event) => {
	try {
		const rawQuery = Object.fromEntries(event.url.searchParams.entries());
		const result = await listAssetAssignments(event.locals.user, rawQuery);
		return json(result, {
			headers: { 'cache-control': 'private, no-store' }
		});
	} catch (err) {
		return toErrorResponse(err);
	}
};

export const POST: RequestHandler = async (event) => {
	try {
		const body = await event.request.json();
		const ip = getSafeClientIp(event);
		const result = await issueAssetAssignment(event.locals.user, body, ip);
		return json(result, {
			status: result.idempotentReplay ? 200 : 201,
			headers: { 'cache-control': 'private, no-store' }
		});
	} catch (err) {
		return toErrorResponse(err);
	}
};
