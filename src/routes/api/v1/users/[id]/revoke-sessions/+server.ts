import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { revokeAllSessions } from '$lib/server/services/userService';
import { toErrorResponse } from '$lib/shared/errors';
import { assertCan } from '$lib/server/policy';
import { getSafeClientIp } from '$lib/server/http/clientIp';
const headers = { 'cache-control': 'private, no-store' };

export const POST: RequestHandler = async (event) => {
	try {
		assertCan(event.locals.user, 'session:revoke');

		const result = await revokeAllSessions(
			event.locals.user,
			event.params.id,
			getSafeClientIp(event)
		);
		return json(result, { headers });
	} catch (e) {
		return toErrorResponse(e);
	}
};
