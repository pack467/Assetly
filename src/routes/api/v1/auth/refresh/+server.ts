import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { refreshSchema } from '$lib/shared/schemas/auth';
import { refreshUserSession } from '$lib/server/auth/service';
import { REFRESHTOKEN_COOKIE, setAuthCookies } from '$lib/server/auth/tokens';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { AppError, toErrorResponse } from '$lib/shared/errors';

export const POST: RequestHandler = async (event) => {
	try {
		let body: Record<string, unknown> = {};
		try {
			body = await event.request.json();
		} catch {
			// Body opsional jika refresh token dikirim via cookie httpOnly
		}

		const parsed = refreshSchema.parse(body);
		const requestOrigin = event.request.headers.get('origin')?.trim() || null;
		const isSameOrigin = Boolean(requestOrigin && requestOrigin === event.url.origin);
		// Keamanan cookie (#1): Pembacaan refresh token dari cookie httpOnly HANYA diizinkan untuk request same-origin
		const rawRefreshToken =
			parsed.refreshToken ?? (isSameOrigin ? event.cookies.get(REFRESHTOKEN_COOKIE) : undefined);

		if (!rawRefreshToken) {
			throw new AppError('UNAUTHENTICATED', 'Refresh token tidak ditemukan.');
		}

		const ip = getSafeClientIp(event);
		const result = await refreshUserSession({
			refreshToken: rawRefreshToken,
			deviceInfo: parsed.deviceInfo ?? event.request.headers.get('user-agent') ?? undefined,
			ip
		});

		setAuthCookies(event.cookies, result);

		return json({
			accessToken: result.accessToken,
			refreshToken: result.refreshToken,
			sessionId: result.sessionId,
			expiresAt: result.expiresAt.toISOString(),
			user: result.user
		});
	} catch (err) {
		return toErrorResponse(err);
	}
};
