import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { error as svelteKitHttpError } from '@sveltejs/kit';
import svelteConfig from '../svelte.config.js';
import { handle } from '../src/hooks.server';
import { prisma } from '../src/lib/server/db';
import { hashPassword } from '../src/lib/server/auth/password';
import { loginUser } from '../src/lib/server/auth/service';
import { ACCESSTOKEN_COOKIE, REFRESHTOKEN_COOKIE } from '../src/lib/server/auth/tokens';
import { logger } from '../src/lib/server/logger';
import { deletePrivateEvidenceFile, MAX_EVIDENCE_BYTES } from '../src/lib/server/storage';
import { toErrorResponse } from '../src/lib/shared/errors';
import { uploadEvidenceMetaSchema } from '../src/lib/shared/schemas/loan';
import { POST as evidencePostHandler } from '../src/routes/api/v1/evidence/+server';
import { POST as loginPostHandler } from '../src/routes/api/v1/auth/login/+server';
import { createMobileApiClient } from '../src/lib/client/api';
import { createMemoryTokenStorage } from '../src/lib/client/tokenStorage';
import { createMemoryOfflineQueueStorage } from '../src/lib/client/offlineQueue';
import {
	enqueueOfflineOperation,
	syncPendingOperations
} from '../src/lib/client/syncManager';

function buildJpegBufferOfSize(byteLength: number): Buffer {
	const header = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
	const footer = Buffer.from([0xff, 0xd9]);
	const bodyLen = Math.max(0, byteLength - header.length - footer.length);
	return Buffer.concat([header, Buffer.alloc(bodyLen, 0x42), footer]);
}

describe('Batch A: Upload Foto >512KB, FormData Sync, Error Mapping (413/400/409), & Pemusatan CSRF', () => {
	let borrowerUser: {
		id: string;
		name: string;
		email: string;
		role: 'BORROWER';
		isActive: boolean;
	};
	let borrowerAccessToken = '';
	let borrowerRefreshToken = '';
	let testLocationId = '';
	const plainPassword = 'BatchAPassword!2026';
	const createdImageKeys: string[] = [];

	beforeAll(async () => {
		const suffix = randomUUID().slice(0, 8);
		const email = `batch-a-${suffix}@itam.local`;

		const createdUser = await prisma.user.create({
			data: {
				name: `Peminjam Batch A ${suffix}`,
				email,
				passwordHash: await hashPassword(plainPassword),
				role: 'BORROWER',
				isActive: true
			}
		});
		borrowerUser = {
			id: createdUser.id,
			name: createdUser.name,
			email: createdUser.email,
			role: 'BORROWER',
			isActive: true
		};

		const loc = await prisma.location.create({
			data: {
				name: `Lokasi Batch A ${suffix}`,
				latitude: -6.2,
				longitude: 106.8166,
				radiusM: 100,
				isActive: true
			}
		});
		testLocationId = loc.id;

		const loginRes = await loginUser({
			email,
			password: plainPassword,
			ip: '127.0.0.1'
		});
		borrowerAccessToken = loginRes.accessToken;
		borrowerRefreshToken = loginRes.refreshToken;
	});

	afterAll(async () => {
		for (const key of createdImageKeys) {
			await deletePrivateEvidenceFile(key);
		}
	});

	it('1. menolak permintaan POST /api/v1/evidence yang tidak terautentikasi (401) SEBELUM body request dibaca', async () => {
		let formDataReadCount = 0;
		let jsonReadCount = 0;

		const fakeMultipartReq = {
			headers: new Headers({ 'content-type': 'multipart/form-data; boundary=---xyz' }),
			formData: async () => {
				formDataReadCount += 1;
				return new FormData();
			},
			json: async () => {
				jsonReadCount += 1;
				return {};
			}
		};

		const unauthMultipartRes = await evidencePostHandler({
			request: fakeMultipartReq,
			locals: { requestId: 'req-unauth-1', user: null, sessionId: null },
			getClientAddress: () => '127.0.0.1'
		} as never);

		expect(unauthMultipartRes.status).toBe(401);
		expect(formDataReadCount).toBe(0);
		expect(jsonReadCount).toBe(0);

		const fakeJsonReq = {
			headers: new Headers({ 'content-type': 'application/json' }),
			formData: async () => {
				formDataReadCount += 1;
				return new FormData();
			},
			json: async () => {
				jsonReadCount += 1;
				return { imageBase64: 'A'.repeat(1_000_000) };
			}
		};

		const unauthJsonRes = await evidencePostHandler({
			request: fakeJsonReq,
			locals: { requestId: 'req-unauth-2', user: null, sessionId: null },
			getClientAddress: () => '127.0.0.1'
		} as never);

		expect(unauthJsonRes.status).toBe(401);
		expect(formDataReadCount).toBe(0);
		expect(jsonReadCount).toBe(0);
	});

	it('2. mengunggah foto > 512 KB (1.2 MB) sebagai FormData biner dari syncManager melewati hooks.server.ts (lintas-origin Capacitor)', async () => {
		// Pastikan pemeriksaan form CSRF bawaan SvelteKit dinonaktifkan (via csrf.trustedOrigins: ['*'] di SvelteKit 2.19+) agar multipart/form-data dari APK tidak diblokir sebelum hooks.server.ts
		expect(svelteConfig.kit?.csrf?.trustedOrigins).toContain('*');

		const jpeg12Mb = buildJpegBufferOfSize(1_200_000); // > 512 KB dan < 5 MB
		const dataUrl = `data:image/jpeg;base64,${jpeg12Mb.toString('base64')}`;

		const queueStorage = createMemoryOfflineQueueStorage();
		const tokenStorage = createMemoryTokenStorage({
			accessToken: borrowerAccessToken,
			refreshToken: 'dummy-refresh-token'
		});

		let receivedBodyWasFormData = false;
		let uploadedFileByteSize = 0;

		const prevCors = process.env.CORS_ALLOWED_ORIGINS;
		process.env.CORS_ALLOWED_ORIGINS = 'https://localhost,capacitor://localhost';

		try {
			const mockFetch: typeof fetch = async (input, init) => {
				const urlObj = new URL(String(input));
				const headers = new Headers(init?.headers ?? {});
				headers.set('origin', 'https://localhost');

				if (urlObj.pathname === '/api/v1/evidence') {
					receivedBodyWasFormData = init?.body instanceof FormData;
					const req = new Request(urlObj.toString(), {
						method: init?.method ?? 'POST',
						headers,
						body: init?.body as BodyInit
					});

					return handle({
						event: {
							url: urlObj,
							request: req,
							locals: {} as App.Locals,
							cookies: { get: () => undefined, set: () => {}, delete: () => {} } as never,
							getClientAddress: () => '127.0.0.1'
						} as never,
						resolve: async (ev) => {
							const res = await evidencePostHandler(ev as never);
							if (res.status === 201) {
								const cloned = await res.clone().json();
								if (cloned?.evidence?.imageKey) {
									createdImageKeys.push(cloned.evidence.imageKey);
								}
								uploadedFileByteSize = jpeg12Mb.byteLength;
							}
							return res;
						}
					});
				}

				if (urlObj.pathname === '/api/v1/sync') {
					const parsed = JSON.parse(String(init?.body));
					return new Response(
						JSON.stringify({
							results: [
								{
									clientOpId: parsed.operations[0].clientOpId,
									status: 'ACCEPTED',
									idempotentReplay: false,
									conflictReason: null
								}
							]
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } }
					);
				}

				return new Response('{}', { status: 404 });
			};

			const apiClient = createMobileApiClient({
				baseUrl: 'http://itam.internal',
				storage: tokenStorage,
				fetchFn: mockFetch
			});

			const queued = await enqueueOfflineOperation(
				{
					userId: borrowerUser.id,
					type: 'LOAN_CREATE',
					label: 'Pinjam Laptop Foto 1.2 MB',
					payload: {
						purpose: 'Uji Foto Besar > 512 KB',
						expectedReturnAt: new Date(Date.now() + 86400_000).toISOString(),
						items: [{ assetId: randomUUID() }]
					},
					pendingEvidence: {
						purpose: 'CHECKOUT',
						captureSource: 'CAMERA',
						takenAtDevice: new Date().toISOString(),
						gpsAvailable: true,
						latitude: -6.2,
						longitude: 106.8166,
						accuracyM: 10,
						isMockLocation: false,
						locationId: testLocationId,
						imageBase64: dataUrl,
						mimeType: 'image/jpeg'
					}
				},
				queueStorage
			);

			const outcome = await syncPendingOperations({
				apiClient,
				storage: queueStorage,
				force: true
			});

			expect(receivedBodyWasFormData).toBe(true);
			expect(uploadedFileByteSize).toBe(1_200_000);
			expect(outcome.accepted).toBe(1);

			const synced = await queueStorage.getById(queued.clientOpId);
			expect(synced?.syncState).toBe('ACCEPTED');
			expect(synced?.pendingEvidence?.uploadedEvidenceId).toBeTruthy();
		} finally {
			process.env.CORS_ALLOWED_ORIGINS = prevCors;
		}
	});

	it('3. menolak foto > 5 MB serta error stream BODY_SIZE_LIMIT (SvelteKitError 413) dengan status HTTP 413 (bukan 500)', async () => {
		// A. Skema uploadEvidenceMetaSchema wajib membatasi panjang maksimum imageBase64 (.max())
		const hugeBase64 = 'A'.repeat(8_000_000);
		expect(
			uploadEvidenceMetaSchema.safeParse({
				purpose: 'CHECKOUT',
				takenAtDevice: new Date().toISOString(),
				gpsAvailable: true,
				latitude: -6.2,
				longitude: 106.8,
				imageBase64: hugeBase64
			}).success
		).toBe(false);

		// B. Multipart file > 5 MB ditolak dengan kode HTTP 413
		const oversizedJpeg = buildJpegBufferOfSize(MAX_EVIDENCE_BYTES + 200_000);
		const fd = new FormData();
		fd.set(
			'file',
			new File([new Uint8Array(oversizedJpeg)], 'too-large.jpg', { type: 'image/jpeg' })
		);
		fd.set('purpose', 'CHECKOUT');
		fd.set('captureSource', 'CAMERA');
		fd.set('takenAtDevice', new Date().toISOString());
		fd.set('gpsAvailable', 'true');
		fd.set('latitude', '-6.2');
		fd.set('longitude', '106.8166');

		const multipartReq = new Request('http://localhost/api/v1/evidence', {
			method: 'POST',
			body: fd
		});

		const multipartRes = await evidencePostHandler({
			request: multipartReq,
			locals: { requestId: 'req-413-mp', user: borrowerUser, sessionId: 'sid-1' },
			getClientAddress: () => '127.0.0.1'
		} as never);
		expect(multipartRes.status).toBe(413);

		// C. JSON imageBase64 > batas 5 MB ditolak dengan kode HTTP 413
		const jsonReq = new Request('http://localhost/api/v1/evidence', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				purpose: 'CHECKOUT',
				captureSource: 'CAMERA',
				takenAtDevice: new Date().toISOString(),
				gpsAvailable: true,
				latitude: -6.2,
				longitude: 106.8166,
				imageBase64: `data:image/jpeg;base64,${oversizedJpeg.toString('base64')}`
			})
		});

		const jsonRes = await evidencePostHandler({
			request: jsonReq,
			locals: { requestId: 'req-413-json', user: borrowerUser, sessionId: 'sid-1' },
			getClientAddress: () => '127.0.0.1'
		} as never);
		expect(jsonRes.status).toBe(413);

		// D. Simulasi SvelteKitError(413, 'Payload Too Large', ...) dari get_raw_body adapter-node & HttpError(413)
		const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined as never);
		try {
			class SimulatedSvelteKitError extends Error {
				status: number;
				text: string;
				constructor(status: number, text: string, message: string) {
					super(message);
					this.status = status;
					this.text = text;
				}
			}

			const direct413 = toErrorResponse(
				new SimulatedSvelteKitError(
					413,
					'Payload Too Large',
					'request body size exceeded BODY_SIZE_LIMIT'
				)
			);
			expect(direct413.status).toBe(413);

			// Saat ReadableStream Request.formData() gagal karena controller.error(SvelteKitError)
			const streamWrappedErr = new TypeError('Failed to parse body as FormData.', {
				cause: new SimulatedSvelteKitError(
					413,
					'Payload Too Large',
					'Content-length exceeds limit'
				)
			});
			const wrapped413 = toErrorResponse(streamWrappedErr);
			expect(wrapped413.status).toBe(413);

			try {
				svelteKitHttpError(413, 'Payload Too Large');
			} catch (kitErr) {
				const httpErr413 = toErrorResponse(kitErr);
				expect(httpErr413.status).toBe(413);
			}

			expect(errorSpy).not.toHaveBeenCalled();
		} finally {
			errorSpy.mockRestore();
		}
	});

	it('4. memetakan SyntaxError (JSON rusak) ke 400 VALIDATION_ERROR dan Prisma P2002 ke 409 DUPLICATE_OPERATION di toErrorResponse', async () => {
		const malformedLoginReq = new Request('http://localhost/api/v1/auth/login', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: '{"email": "broken-json'
		});

		const badJsonRes = await loginPostHandler({
			request: malformedLoginReq,
			locals: { requestId: 'req-bad-json', user: null, sessionId: null },
			cookies: { set: () => {} },
			getClientAddress: () => '127.0.0.1'
		} as never);

		expect(badJsonRes.status).toBe(400);
		const badJsonBody = await badJsonRes.json();
		expect(badJsonBody.error.code).toBe('VALIDATION_ERROR');

		const p2002Err = new Prisma.PrismaClientKnownRequestError(
			'Unique constraint failed on the fields: (`name`)',
			{
				code: 'P2002',
				clientVersion: '6.6.0',
				meta: { target: ['name'], modelName: 'Category' }
			}
		);
		const dupRes = toErrorResponse(p2002Err);
		expect(dupRes.status).toBe(409);
		const dupBody = await dupRes.json();
		expect(dupBody.error.code).toBe('DUPLICATE_OPERATION');
		expect(JSON.stringify(dupBody)).not.toContain('modelName');
	});

	it('5. mengizinkan login/refresh klien native APK tanpa header Origin namun tetap memblokir serangan CSRF browser (form lintas-situs, Sec-Fetch-Site: cross-site, Origin: null)', async () => {
		const prevCors = process.env.CORS_ALLOWED_ORIGINS;
		process.env.CORS_ALLOWED_ORIGINS = 'https://localhost,capacitor://localhost';

		try {
			// A. Klien native APK / HTTP memanggil POST /api/v1/auth/login TANPA header Origin & Content-Type: application/json -> DIIZINKAN (200)
			const nativeLoginRes = await handle({
				event: {
					url: new URL('http://itam.local/api/v1/auth/login'),
					request: new Request('http://itam.local/api/v1/auth/login', {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({ email: borrowerUser.email, password: plainPassword })
					}),
					locals: {} as App.Locals,
					cookies: { get: () => undefined, set: () => {} } as never,
					getClientAddress: () => '127.0.0.1'
				} as never,
				resolve: async () => new Response('native-login-ok', { status: 200 })
			});
			expect(nativeLoginRes.status).toBe(200);

			// B. Serangan CSRF browser via HTML <form> (application/x-www-form-urlencoded) tanpa header Origin ke /api/v1/auth/login -> DITOLAK 403
			const browserFormLoginCsrf = await handle({
				event: {
					url: new URL('http://itam.local/api/v1/auth/login'),
					request: new Request('http://itam.local/api/v1/auth/login', {
						method: 'POST',
						headers: { 'content-type': 'application/x-www-form-urlencoded' },
						body: 'email=admin%40itam.local&password=123'
					}),
					locals: {} as App.Locals,
					cookies: { get: () => undefined } as never
				} as never,
				resolve: async () => new Response('should-block-form-csrf', { status: 200 })
			});
			expect(browserFormLoginCsrf.status).toBe(403);

			// C. Serangan CSRF browser dengan Sec-Fetch-Site: cross-site (meski tanpa header Origin) ke /api/v1/auth/login -> DITOLAK 403
			const crossSiteFetchLogin = await handle({
				event: {
					url: new URL('http://itam.local/api/v1/auth/login'),
					request: new Request('http://itam.local/api/v1/auth/login', {
						method: 'POST',
						headers: {
							'content-type': 'application/json',
							'sec-fetch-site': 'cross-site'
						},
						body: '{}'
					}),
					locals: {} as App.Locals,
					cookies: { get: () => undefined } as never
				} as never,
				resolve: async () => new Response('should-block-sec-fetch-site', { status: 200 })
			});
			expect(crossSiteFetchLogin.status).toBe(403);

			// D. Serangan CSRF browser dari sandboxed iframe dengan header literal "Origin: null" -> DITOLAK 403
			const nullOriginLogin = await handle({
				event: {
					url: new URL('http://itam.local/api/v1/auth/login'),
					request: new Request('http://itam.local/api/v1/auth/login', {
						method: 'POST',
						headers: {
							origin: 'null',
							'content-type': 'application/json'
						},
						body: '{}'
					}),
					locals: {} as App.Locals,
					cookies: { get: () => undefined } as never
				} as never,
				resolve: async () => new Response('should-block-null-origin', { status: 200 })
			});
			expect(nullOriginLogin.status).toBe(403);

			// E. Endpoint tulis berbasis cookie (/api/v1/loans) tanpa Origin & tanpa Bearer -> TETAP DITOLAK 403
			const cookieEndpointNoOrigin = await handle({
				event: {
					url: new URL('http://itam.local/api/v1/loans'),
					request: new Request('http://itam.local/api/v1/loans', {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: '{}'
					}),
					locals: {} as App.Locals,
					cookies: { get: () => undefined } as never
				} as never,
				resolve: async () => new Response('should-block-cookie-no-origin', { status: 200 })
			});
			expect(cookieEndpointNoOrigin.status).toBe(403);
		} finally {
			process.env.CORS_ALLOWED_ORIGINS = prevCors;
		}
	});

	it('6. menolak POST ber-cookie sesi aktif dari Origin asing (https://evil.example) dengan Content-Type multipart/form-data dan application/x-www-form-urlencoded (403 CSRF)', async () => {
		const prevCors = process.env.CORS_ALLOWED_ORIGINS;
		process.env.CORS_ALLOWED_ORIGINS = 'https://localhost,capacitor://localhost';

		const activeSessionCookies = {
			get: (name: string) => {
				if (name === ACCESSTOKEN_COOKIE) return borrowerAccessToken;
				if (name === REFRESHTOKEN_COOKIE) return borrowerRefreshToken;
				return undefined;
			},
			set: () => {},
			delete: () => {}
		};

		try {
			let handlerReached = false;

			// A. Serangan CSRF multipart/form-data dengan cookie sesi aktif & Origin asing -> WAJIB 403 sebelum mencapai handler
			const evilFormData = new FormData();
			evilFormData.set(
				'file',
				new File([new Uint8Array(buildJpegBufferOfSize(1024))], 'csrf.jpg', {
					type: 'image/jpeg'
				})
			);
			evilFormData.set('purpose', 'CHECKOUT');
			evilFormData.set('takenAtDevice', new Date().toISOString());

			const multipartCsrfRes = await handle({
				event: {
					url: new URL('http://itam.local/api/v1/evidence'),
					request: new Request('http://itam.local/api/v1/evidence', {
						method: 'POST',
						headers: {
							origin: 'https://evil.example',
							cookie: `${ACCESSTOKEN_COOKIE}=${borrowerAccessToken}; ${REFRESHTOKEN_COOKIE}=${borrowerRefreshToken}`
						},
						body: evilFormData
					}),
					locals: {} as App.Locals,
					cookies: activeSessionCookies as never,
					getClientAddress: () => '127.0.0.1'
				} as never,
				resolve: async () => {
					handlerReached = true;
					return new Response('should-never-reach-handler', { status: 200 });
				}
			});

			expect(multipartCsrfRes.status).toBe(403);
			expect(handlerReached).toBe(false);
			const multipartErrBody = await multipartCsrfRes.json();
			expect(multipartErrBody.error.code).toBe('FORBIDDEN');

			// B. Serangan CSRF application/x-www-form-urlencoded dengan cookie sesi aktif & Origin asing -> WAJIB 403 sebelum mencapai handler
			const urlEncodedCsrfRes = await handle({
				event: {
					url: new URL('http://itam.local/api/v1/loans'),
					request: new Request('http://itam.local/api/v1/loans', {
						method: 'POST',
						headers: {
							origin: 'https://evil.example',
							'content-type': 'application/x-www-form-urlencoded',
							cookie: `${ACCESSTOKEN_COOKIE}=${borrowerAccessToken}; ${REFRESHTOKEN_COOKIE}=${borrowerRefreshToken}`
						},
						body: 'purpose=SeranganCSRF&expectedReturnAt=2026-12-31'
					}),
					locals: {} as App.Locals,
					cookies: activeSessionCookies as never,
					getClientAddress: () => '127.0.0.1'
				} as never,
				resolve: async () => {
					handlerReached = true;
					return new Response('should-never-reach-handler', { status: 200 });
				}
			});

			expect(urlEncodedCsrfRes.status).toBe(403);
			expect(handlerReached).toBe(false);
			const urlEncodedErrBody = await urlEncodedCsrfRes.json();
			expect(urlEncodedErrBody.error.code).toBe('FORBIDDEN');
		} finally {
			process.env.CORS_ALLOWED_ORIGINS = prevCors;
		}
	});
});
