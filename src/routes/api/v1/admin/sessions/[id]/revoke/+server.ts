import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { revokeSessionByAdmin } from '$lib/server/auth/service';
import { toErrorResponse } from '$lib/shared/errors';

export const POST: RequestHandler = async (event) => {
	try {
		const ip = getSafeClientIp(event);
		const revoked = await revokeSessionByAdmin({
			actor: event.locals.user,
			targetSessionId: event.params.id,
			ip
		});

		return json({
			sessionId: revoked.id,
			revokedAt: revoked.revokedAt?.toISOString() ?? null
		});
	} catch (err) {
		return toErrorResponse(err);
	}
};
