import { randomUUID } from 'node:crypto';
import type { Handle } from '@sveltejs/kit';
import { refreshSessionFromCookie, resolveAuthenticatedSession } from '$lib/server/auth/service';
import { ACCESSTOKEN_COOKIE, REFRESHTOKEN_COOKIE, setAuthCookies } from '$lib/server/auth/tokens';
import { getCorsHeadersForOrigin } from '$lib/server/cors';
import { getSafeClientIp } from '$lib/server/http/clientIp';
import { ensureBackgroundSchedulerStarted } from '$lib/server/jobs';
import { logger } from '$lib/server/logger';
import { AppError, toErrorResponse } from '$lib/shared/errors';

function compareSemver(a: string, b: string): number {
	const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
	const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
	for (let i = 0; i < 3; i++) {
		const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

function applyHeaders(response: Response, headersToApply: Record<string, string>): Response {
	for (const [key, value] of Object.entries(headersToApply)) {
		response.headers.set(key, value);
	}
	return response;
}

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export const handle: Handle = async ({ event, resolve }) => {
	ensureBackgroundSchedulerStarted();
	event.locals.requestId = randomUUID();
	event.locals.user = null;
	event.locals.sessionId = null;

	const vaultPath = /^\/api\/v1\/assets\/[^/]+\/secrets(?:\/|$)/.test(event.url.pathname);
	if (vaultPath) event.setHeaders({ 'cache-control': 'private, no-store' });
	const hasOriginHeader = event.request.headers.has('origin');
	const requestOrigin = event.request.headers.get('origin')?.trim() || null;
	const corsHeaders = getCorsHeadersForOrigin(requestOrigin);
	const method = event.request.method.toUpperCase();
	const secFetchSite = event.request.headers.get('sec-fetch-site')?.trim().toLowerCase() || null;
	const isBrowserCrossOriginFetch =
		secFetchSite !== null && secFetchSite !== 'same-origin' && secFetchSite !== 'none';
	const contentType = (event.request.headers.get('content-type') || '').toLowerCase();
	const isJsonContentType = contentType.includes('application/json');

	// Tangani preflight OPTIONS untuk endpoint API (termasuk origin Capacitor)
	if (method === 'OPTIONS' && event.url.pathname.startsWith('/api/')) {
		if (!corsHeaders) {
			return new Response(null, {
				status: 403,
				headers: {
					vary: 'Origin',
					'x-request-id': event.locals.requestId
				}
			});
		}

		return new Response(null, {
			status: 204,
			headers: {
				...corsHeaders,
				'x-request-id': event.locals.requestId
			}
		});
	}

	const authHeader = event.request.headers.get('authorization');
	const hasBearerHeader = Boolean(authHeader && authHeader.toLowerCase().startsWith('bearer '));
	const isSameOrigin = Boolean(requestOrigin && requestOrigin === event.url.origin);
	const isPublicTokenBootstrapEndpoint =
		event.url.pathname === '/api/v1/auth/login' || event.url.pathname === '/api/v1/auth/refresh';
	const isPublicUnversionedApi =
		event.url.pathname === '/api/v1/health' ||
		event.url.pathname === '/api/v1/outages/active' ||
		event.url.pathname.startsWith('/api/v1/quick-report/');

	// Bagian 12 (#1): Pengecekan Origin / CSRF terpusat untuk seluruh metode tulis (POST, PUT, PATCH, DELETE)
	if (STATE_CHANGING_METHODS.has(method)) {
		if (hasBearerHeader) {
			// Request dengan Bearer (APK Capacitor / klien API): bila mengirim header Origin atau Sec-Fetch-Site lintas-origin, wajib terdaftar di CORS_ALLOWED_ORIGINS
			const hasDisallowedOriginHeader =
				hasOriginHeader &&
				(!requestOrigin || requestOrigin === 'null' || (!isSameOrigin && !corsHeaders));
			if (hasDisallowedOriginHeader || (isBrowserCrossOriginFetch && !corsHeaders)) {
				const forbiddenBearer = toErrorResponse(
					new AppError('FORBIDDEN', 'Origin permintaan tidak diizinkan oleh kebijakan CORS.')
				);
				forbiddenBearer.headers.set('x-request-id', event.locals.requestId);
				forbiddenBearer.headers.set('vary', 'Origin');
				return forbiddenBearer;
			}
		} else {
			// Request tanpa Bearer (berbasis cookie di Web Admin): WAJIB same-origin (Origin === event.url.origin dan bukan request cross-site browser).
			// Pengecualian terbatas hanya untuk /auth/login dan /auth/refresh dari:
			// 1) origin Capacitor yang diizinkan di CORS_ALLOWED_ORIGINS, atau
			// 2) klien native APK / HTTP yang tidak mengirim header Origin sama sekali (bukan "Origin: null"), bukan fetch lintas-situs browser, dan memakai Content-Type: application/json (tidak dapat dikirim oleh HTML <form> CSRF).
			const allowedSameOriginCookie = isSameOrigin && !isBrowserCrossOriginFetch;
			const allowedCapacitorBootstrap = isPublicTokenBootstrapEndpoint && corsHeaders !== null;
			const allowedNativeJsonBootstrap =
				isPublicTokenBootstrapEndpoint &&
				!hasOriginHeader &&
				!isBrowserCrossOriginFetch &&
				isJsonContentType;

			if (!allowedSameOriginCookie && !allowedCapacitorBootstrap && !allowedNativeJsonBootstrap) {
				const csrfResp = toErrorResponse(
					new AppError(
						'FORBIDDEN',
						'Permintaan ditolak: Origin tidak sah untuk sesi berbasis cookie (proteksi CSRF).'
					)
				);
				csrfResp.headers.set('x-request-id', event.locals.requestId);
				if (requestOrigin) {
					csrfResp.headers.set('vary', 'Origin');
				}
				return csrfResp;
			}
		}
	}

	// Bagian 15 & S-06: Paksa pembaruan aplikasi Android lama bila MIN_APP_VERSION diatur
	// (APK generasi awal 0.1.0 yang belum mengirim X-App-Version diperlakukan sebagai versi 0.1.0 sehingga wajib update begitu MIN_APP_VERSION > 0.1.0)
	const minVersion = process.env.MIN_APP_VERSION?.trim();
	const clientVersion = event.request.headers.get('x-app-version')?.trim() || null;
	if (minVersion) {
		const isMobileApiClient =
			Boolean(clientVersion) ||
			(event.url.pathname.startsWith('/api/') &&
				!isPublicUnversionedApi &&
				(hasBearerHeader || (Boolean(requestOrigin) && corsHeaders !== null && !isSameOrigin)));

		const effectiveClientVersion = clientVersion ?? '0.1.0';
		if (isMobileApiClient && compareSemver(effectiveClientVersion, minVersion) < 0) {
			const updateResp = toErrorResponse(
				new AppError(
					'APP_UPDATE_REQUIRED',
					clientVersion
						? `Versi aplikasi (${clientVersion}) sudah usang. Harap perbarui ke minimal versi ${minVersion}.`
						: `Aplikasi versi lama belum menyertakan identitas versi terbaru. Harap perbarui aplikasi ITAM ke minimal versi ${minVersion}.`,
					{ minAppVersion: minVersion, currentVersion: clientVersion }
				)
			);
			updateResp.headers.set('x-request-id', event.locals.requestId);
			return corsHeaders ? applyHeaders(updateResp, corsHeaders) : updateResp;
		}
	}

	let token: string | null = null;
	if (hasBearerHeader && authHeader) {
		token = authHeader.slice(7).trim();
	} else {
		token = event.cookies.get(ACCESSTOKEN_COOKIE) ?? null;
	}

	if (token) {
		const auth = await resolveAuthenticatedSession(token);
		if (auth) {
			event.locals.user = auth.user;
			event.locals.sessionId = auth.sessionId;
		}
	}

	// #5, #1 & #7: Refresh otomatis sesi berbasis cookie ketika access token kedaluwarsa, dikecualikan untuk login/refresh/logout, endpoint publik QR Lapor Cepat (2A-2), dan request cross-site
	const isPublicGuestEndpoint =
		event.url.pathname.startsWith('/api/v1/quick-report/') ||
		event.url.pathname === '/api/v1/outages/active';
	const isAuthTokenEndpoint =
		isPublicTokenBootstrapEndpoint ||
		event.url.pathname === '/api/v1/auth/logout' ||
		isPublicGuestEndpoint;
	const isCrossSiteFetch = event.request.headers.get('sec-fetch-site') === 'cross-site';
	const canAutoRefreshCookie =
		!event.locals.user &&
		!hasBearerHeader &&
		!isAuthTokenEndpoint &&
		!isCrossSiteFetch &&
		(!requestOrigin || isSameOrigin);

	if (canAutoRefreshCookie) {
		const rawRefreshToken = event.cookies.get(REFRESHTOKEN_COOKIE) ?? null;
		if (rawRefreshToken) {
			const clientIp = getSafeClientIp(event);

			const refreshed = await refreshSessionFromCookie({
				refreshToken: rawRefreshToken,
				deviceInfo: event.request.headers.get('user-agent') ?? undefined,
				ip: clientIp
			});

			if (refreshed) {
				event.locals.user = refreshed.user;
				event.locals.sessionId = refreshed.sessionId;
				setAuthCookies(event.cookies, refreshed);
			}
		}
	}

	const start = Date.now();
	const response = await resolve(event);
	const durationMs = Date.now() - start;

	if (event.url.pathname.startsWith('/api/')) {
		logger.info({
			requestId: event.locals.requestId,
			method: event.request.method,
			path: vaultPath ? '/api/v1/assets/[id]/secrets' : event.url.pathname,
			status: response.status,
			durationMs,
			userId: event.locals.user?.id ?? null
		});
	}

	response.headers.set('x-request-id', event.locals.requestId);
	if (corsHeaders) {
		applyHeaders(response, corsHeaders);
	} else if (requestOrigin) {
		response.headers.set('vary', 'Origin');
	}

	return response;
};
