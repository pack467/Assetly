import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { logoutUserSession } from '$lib/server/auth/service';
import { clearAuthCookies, REFRESHTOKEN_COOKIE } from '$lib/server/auth/tokens';
import { toErrorResponse } from '$lib/shared/errors';
import { logoutSchema } from '$lib/shared/schemas/auth';

export const POST: RequestHandler = async (event) => {
	try {
		let ip: string | undefined;
		try {
			ip = event.getClientAddress?.();
		} catch {
			ip = undefined;
		}

		let bodyRefreshToken: string | null = null;
		const rawBody = await event.request.text();
		if (rawBody.trim().length > 0) {
			const parsedJson = JSON.parse(rawBody) as unknown;
			const validated = logoutSchema.parse(parsedJson);
			bodyRefreshToken = validated.refreshToken ?? null;
		}

		const cookieRefreshToken = event.cookies.get(REFRESHTOKEN_COOKIE) ?? null;
		const effectiveRefreshToken = bodyRefreshToken ?? cookieRefreshToken ?? undefined;

		if (event.locals.sessionId || effectiveRefreshToken) {
			await logoutUserSession({
				sessionId: event.locals.sessionId ?? undefined,
				actorId: event.locals.user?.id ?? undefined,
				refreshToken: effectiveRefreshToken,
				ip
			});
		}

		return json({ status: 'logged_out' });
	} catch (err) {
		return toErrorResponse(err);
	} finally {
		clearAuthCookies(event.cookies);
	}
};
