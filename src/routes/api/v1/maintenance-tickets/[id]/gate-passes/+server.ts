import type { RequestHandler } from './$types';
import { json } from '@sveltejs/kit';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { issueGatePass } from '$lib/server/services/rmaService';
import { toErrorResponse } from '$lib/shared/errors';
export const POST: RequestHandler = async (event) => {
	try {
		const result = await issueGatePass(
			event.locals.user,
			event.params.id,
			await event.request.json(),
			getSafeClientIp(event)
		);
		return json(result, { headers: { 'cache-control': 'private, no-store' } });
	} catch (err) {
		return toErrorResponse(err);
	}
};
