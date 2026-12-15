import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import * as OTPAuth from 'otpauth';
import { prisma } from '../src/lib/server/db';
import type { PolicyUser } from '../src/lib/server/policy';
import { sha256Hex, sha256HexAsync, sha256HexFallback } from '../src/lib/shared/sha256';
import {
	clearCachedAssets,
	findCachedAssetByCodeOrQr,
	findCachedAssetByCodeOrQrAsync,
	saveCachedAssetScanPayload,
	saveCachedAssetsList
} from '../src/lib/client/offlineQueue';
import { generateRandomQrToken } from '../src/lib/server/services/assetService';
import { GET as getAssetsHandler } from '../src/routes/api/v1/assets/+server';
import { GET as getAssetByIdHandler } from '../src/routes/api/v1/assets/[id]/+server';
import { GET as getAssetByCodeHandler } from '../src/routes/api/v1/assets/by-code/[code]/+server';
import { GET as getAssetByQrHandler } from '../src/routes/api/v1/assets/by-qr/[qrToken]/+server';
import { POST as postEvidenceHandler } from '../src/routes/api/v1/evidence/+server';
import { GET as getEvidenceByIdHandler } from '../src/routes/api/v1/evidence/[id]/+server';
import {
	GET as getLoansHandler,
	POST as postLoanHandler
} from '../src/routes/api/v1/loans/+server';
import { GET as getLoanByIdHandler } from '../src/routes/api/v1/loans/[id]/+server';
import { POST as returnLoanItemHandler } from '../src/routes/api/v1/loan-items/[id]/return/+server';
import {
	GET as getHandoversHandler,
	POST as postHandoverHandler
} from '../src/routes/api/v1/handovers/+server';
import { POST as confirmHandoverHandler } from '../src/routes/api/v1/handovers/[id]/confirm/+server';
import { GET as getDashboardSummaryHandler } from '../src/routes/api/v1/dashboard/summary/+server';
import { GET as getShiftsListHandler } from '../src/routes/api/v1/shifts/+server';
import { GET as getCurrentShiftHandler } from '../src/routes/api/v1/shifts/current/+server';
import { POST as openShiftHandler } from '../src/routes/api/v1/shifts/open/+server';
import { POST as closeShiftHandler } from '../src/routes/api/v1/shifts/[id]/close/+server';
import {
	GET as getSyncListHandler,
	POST as postSyncBatchHandler
} from '../src/routes/api/v1/sync/+server';
import { hashPassword } from '../src/lib/server/auth/password';
import { generateTotpSecret } from '../src/lib/server/auth/totp';
import {
	loginUser,
	refreshUserSession,
	logoutUserSession,
	resolveAuthenticatedSession
} from '../src/lib/server/auth/service';
import {
	getRateLimitBucketCount,
	recordFailedLoginAttempt,
	sweepExpiredRateLimitBuckets
} from '../src/lib/server/auth/rateLimit';
import { getSafeClientIp } from '../src/lib/server/http/clientIp';
import { toErrorResponse } from '../src/lib/shared/errors';
import { ACCESSTOKEN_COOKIE, REFRESHTOKEN_COOKIE } from '../src/lib/server/auth/tokens';
import { updateUser } from '../src/lib/server/services/userService';
import { PATCH as patchUserHandler } from '../src/routes/api/v1/users/[id]/+server';
import { POST as logoutPostHandler } from '../src/routes/api/v1/auth/logout/+server';
import { enrollAdminTotp } from '../scripts/enroll-admin-totp.mjs';

function makeTotpCode(secretBase32: string, timestampMs = Date.now()): string {
	return new OTPAuth.TOTP({
		issuer: 'ITAM',
		algorithm: 'SHA1',
		digits: 6,
		period: 30,
		secret: OTPAuth.Secret.fromBase32(secretBase32)
	}).generate({ timestamp: timestampMs });
}

describe('Batch C: Keamanan Sesi, Anti-Replay TOTP, Rate Limiter, & Kebocoran Data Antar-Peran', () => {
	const plainPassword = 'StrongBatchCPassword!2026';
	let passwordHash = '';

	beforeAll(async () => {
		await prisma.$connect();
		passwordHash = await hashPassword(plainPassword);
	});

	afterAll(async () => {
		await prisma.$disconnect();
	});

	describe('1. Penutupan MFA Fail-Open, Bootstrap CLI TOTP, & Anti-Replay TOTP Atomik (#8)', () => {
		it('menolak login ADMIN tanpa mfaSecret (fail-closed + AuditLog) dan memulihkan lewat bootstrap enrollAdminTotp', async () => {
			const suffix = randomUUID().slice(0, 8);
			const noMfaAdmin = await prisma.user.create({
				data: {
					name: `Admin Tanpa MFA ${suffix}`,
					email: `nomfa-admin-${suffix}@itam.local`,
					passwordHash,
					role: 'ADMIN',
					isActive: true,
					mfaSecret: null
				}
			});

			// 1. Login ADMIN tanpa mfaSecret wajib DITOLAK (bukan lolos fail-open!)
			await expect(
				loginUser({
					email: noMfaAdmin.email,
					password: plainPassword,
					ip: `10.120.1.${Math.floor(Math.random() * 200) + 1}`
				})
			).rejects.toMatchObject({
				code: 'FORBIDDEN',
				status: 403
			});

			const blockAudit = await prisma.auditLog.findFirst({
				where: {
					entityType: 'User',
					entityId: noMfaAdmin.id,
					action: 'ADMIN_LOGIN_BLOCKED_NO_MFA'
				}
			});
			expect(blockAudit).not.toBeNull();

			// 2. Bootstrap mfaSecret melalui enrollAdminTotp lalu login menggunakan kode TOTP harus berhasil
			const bootstrapRes = await enrollAdminTotp({
				prismaClient: prisma,
				email: noMfaAdmin.email
			});
			expect(bootstrapRes.enrolled).toHaveLength(1);
			const secret = bootstrapRes.enrolled[0].secret;
			expect(secret.length).toBeGreaterThanOrEqual(16);

			const code = makeTotpCode(secret);
			const loggedIn = await loginUser({
				email: noMfaAdmin.email,
				password: plainPassword,
				totpCode: code,
				ip: `10.120.2.${Math.floor(Math.random() * 200) + 1}`
			});
			expect(loggedIn.user.id).toBe(noMfaAdmin.id);
		});

		it('mencegah replay kode TOTP yang sama secara berurutan maupun balapan paralel (Promise.allSettled) lewat klaim atomik User.lastTotpStep', async () => {
			const suffix = randomUUID().slice(0, 8);
			const totpSetup = generateTotpSecret(`replay-admin-${suffix}@itam.local`);
			const adminUser = await prisma.user.create({
				data: {
					name: `Admin Replay TOTP ${suffix}`,
					email: `replay-admin-${suffix}@itam.local`,
					passwordHash,
					role: 'ADMIN',
					isActive: true,
					mfaSecret: totpSetup.secret
				}
			});

			const sameOtpCode = makeTotpCode(totpSetup.secret);

			// A. Balapan paralel 5 login bersamaan menggunakan kode TOTP 6-digit yang persis sama -> tepat 1 menang, 4 ditolak 401
			const parallelLogins = await Promise.allSettled(
				Array.from({ length: 5 }, (_, idx) =>
					loginUser({
						email: adminUser.email,
						password: plainPassword,
						totpCode: sameOtpCode,
						ip: `10.121.${idx + 1}.10`
					})
				)
			);

			const fulfilled = parallelLogins.filter((r) => r.status === 'fulfilled');
			const rejected = parallelLogins.filter(
				(r): r is PromiseRejectedResult => r.status === 'rejected'
			);

			expect(fulfilled).toHaveLength(1);
			expect(rejected).toHaveLength(4);
			for (const rej of rejected) {
				expect(rej.reason).toMatchObject({
					code: 'UNAUTHENTICATED',
					status: 401
				});
			}

			// B. Replay berurutan kode TOTP yang sama pada step yang sama juga wajib ditolak 401
			await expect(
				loginUser({
					email: adminUser.email,
					password: plainPassword,
					totpCode: sameOtpCode,
					ip: '10.121.99.99'
				})
			).rejects.toMatchObject({
				code: 'UNAUTHENTICATED',
				status: 401
			});

			const freshAdmin = await prisma.user.findUniqueOrThrow({ where: { id: adminUser.id } });
			expect(freshAdmin.lastTotpStep).not.toBeNull();
		});
	});

	describe('2. Pencabutan Seluruh Sesi Saat Password, mfaSecret, Peran (Role), atau Status Aktif Berubah (#8)', () => {
		it('mencabut seluruh sesi aktif dalam transaksi yang sama saat password, role, mfaSecret (beserta reset lastTotpStep), atau isActive berubah serta membersihkan cookie bila Admin mengubah kredensialnya sendiri', async () => {
			const suffix = randomUUID().slice(0, 8);
			const adminTotp = generateTotpSecret(`sec2-admin-${suffix}@itam.local`);
			const adminDb = await prisma.user.create({
				data: {
					name: `Admin Sec2 ${suffix}`,
					email: `sec2-admin-${suffix}@itam.local`,
					passwordHash,
					role: 'ADMIN',
					isActive: true,
					mfaSecret: adminTotp.secret
				}
			});
			const adminActor = { id: adminDb.id, role: 'ADMIN' as const, isActive: true };

			const targetDb = await prisma.user.create({
				data: {
					name: `Target Sec2 ${suffix}`,
					email: `sec2-target-${suffix}@itam.local`,
					passwordHash,
					role: 'BORROWER',
					isActive: true
				}
			});

			// A. Ganti password -> seluruh sesi lama (multi-device) wajib segera dicabut
			const [sess1, sess2] = await Promise.all([
				loginUser({
					email: targetDb.email,
					password: plainPassword,
					deviceInfo: 'Device 1',
					ip: '10.122.1.1'
				}),
				loginUser({
					email: targetDb.email,
					password: plainPassword,
					deviceInfo: 'Device 2',
					ip: '10.122.1.2'
				})
			]);
			expect(await resolveAuthenticatedSession(sess1.accessToken)).not.toBeNull();
			expect(await resolveAuthenticatedSession(sess2.accessToken)).not.toBeNull();

			const newPass = 'UpdatedPass#BatchC99';
			await updateUser(adminActor, targetDb.id, { password: newPass });

			expect(await resolveAuthenticatedSession(sess1.accessToken)).toBeNull();
			expect(await resolveAuthenticatedSession(sess2.accessToken)).toBeNull();
			await expect(
				refreshUserSession({ refreshToken: sess1.refreshToken, ip: '10.122.1.1' })
			).rejects.toMatchObject({ code: 'UNAUTHENTICATED', status: 401 });

			// B. Ubah role (BORROWER -> OFFICER) -> sesi aktif lama dengan klaim role lama wajib segera dicabut
			const sessAfterPw = await loginUser({
				email: targetDb.email,
				password: newPass,
				ip: '10.122.1.3'
			});
			expect(await resolveAuthenticatedSession(sessAfterPw.accessToken)).not.toBeNull();

			await updateUser(adminActor, targetDb.id, { role: 'OFFICER' });
			expect(await resolveAuthenticatedSession(sessAfterPw.accessToken)).toBeNull();

			// C. Regenerasi TOTP pada Admin sendiri via PATCH /api/v1/users/:id -> mencabut sesi Admin, mereset lastTotpStep, mengembalikan reauthRequired: true, dan menghapus cookie auth
			const adminLogin = await loginUser({
				email: adminDb.email,
				password: plainPassword,
				totpCode: makeTotpCode(adminTotp.secret),
				ip: '10.122.2.1'
			});
			expect(await resolveAuthenticatedSession(adminLogin.accessToken)).not.toBeNull();

			const deletedCookies: string[] = [];
			const patchReq = new Request(`http://localhost/api/v1/users/${adminDb.id}`, {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ regenerateTotp: true })
			});
			const patchRes = await patchUserHandler({
				params: { id: adminDb.id },
				request: patchReq,
				locals: {
					requestId: 'req-self-totp',
					user: adminActor,
					sessionId: adminLogin.sessionId
				},
				cookies: {
					delete: (name: string) => {
						deletedCookies.push(name);
					},
					set: (name: string, val: string) => {
						if (!val) deletedCookies.push(name);
					}
				},
				getClientAddress: () => '10.122.2.1'
			} as never);

			expect(patchRes.status).toBe(200);
			const patchBody = await patchRes.json();
			expect(patchBody.reauthRequired).toBe(true);
			expect(patchBody.totpSetup?.secret).toBeTruthy();
			expect(deletedCookies).toContain(ACCESSTOKEN_COOKIE);
			expect(deletedCookies).toContain(REFRESHTOKEN_COOKIE);

			// Sesi lama Admin sudah dicabut
			expect(await resolveAuthenticatedSession(adminLogin.accessToken)).toBeNull();

			// Dan karena lastTotpStep direset ke null saat mfaSecret baru dibuat, Admin langsung bisa login ulang di detik yang sama dengan TOTP baru!
			const reloginAdmin = await loginUser({
				email: adminDb.email,
				password: plainPassword,
				totpCode: makeTotpCode(patchBody.totpSetup.secret),
				ip: '10.122.2.2'
			});
			expect(reloginAdmin.user.id).toBe(adminDb.id);
		});
	});

	describe('3. Grace Window Refresh 10 Detik, Logout via Body refreshToken, & Balapan Refresh vs Logout (#6 Server, #8)', () => {
		it('mendukung grace window 10 detik pada refreshUserSession untuk perangkat yang sama (termasuk retry setelah koneksi terputus) sekaligus menolak replay dari deviceInfo berbeda', async () => {
			const suffix = randomUUID().slice(0, 8);
			const user = await prisma.user.create({
				data: {
					name: `Borrower Grace ${suffix}`,
					email: `grace-${suffix}@itam.local`,
					passwordHash,
					role: 'BORROWER',
					isActive: true
				}
			});

			const initial = await loginUser({
				email: user.email,
				password: plainPassword,
				deviceInfo: 'Capacitor/Android Assetly 0.1.0',
				ip: '10.123.1.10'
			});

			// A. Dua panggilan refreshUserSession paralel dari perangkat yang sama -> keduanya berhasil tanpa saling menggagalkan
			const [parA, parB] = await Promise.all([
				refreshUserSession({
					refreshToken: initial.refreshToken,
					deviceInfo: 'Capacitor/Android Assetly 0.1.0',
					ip: '10.123.1.10'
				}),
				refreshUserSession({
					refreshToken: initial.refreshToken,
					deviceInfo: 'Capacitor/Android Assetly 0.1.0',
					ip: '10.123.1.10'
				})
			]);

			expect(parA.refreshToken).toBe(parB.refreshToken);
			expect(parA.accessToken).toBe(parB.accessToken);

			// B. Retry jaringan dalam masa grace window 10 detik dari perangkat yang sama -> masih menerima hasil rotasi yang sama
			const retrySameDevice = await refreshUserSession({
				refreshToken: initial.refreshToken,
				deviceInfo: 'Capacitor/Android Assetly 0.1.0',
				ip: '10.123.1.10'
			});
			expect(retrySameDevice.refreshToken).toBe(parA.refreshToken);

			// C. Replay token lama dari deviceInfo berbeda dalam masa grace window -> wajib ditolak 401 UNAUTHENTICATED
			await expect(
				refreshUserSession({
					refreshToken: initial.refreshToken,
					deviceInfo: 'Attacker/Curl 8.0',
					ip: '10.123.1.10'
				})
			).rejects.toMatchObject({
				code: 'UNAUTHENTICATED',
				status: 401
			});
		});

		it('mencabut sesi mobile lewat refreshToken di body POST /api/v1/auth/logout saat accessToken sudah kedaluwarsa, kompatibel body kosong, menolak JSON rusak (400), serta aman dari balapan Promise.all refresh vs logout', async () => {
			const suffix = randomUUID().slice(0, 8);
			const user = await prisma.user.create({
				data: {
					name: `Borrower Logout Race ${suffix}`,
					email: `logout-race-${suffix}@itam.local`,
					passwordHash,
					role: 'BORROWER',
					isActive: true
				}
			});

			// 1. Mobile logout dengan refreshToken di body JSON tanpa locals.sessionId & tanpa cookie
			const mobileSess = await loginUser({
				email: user.email,
				password: plainPassword,
				deviceInfo: 'Capacitor APK',
				ip: '10.123.2.1'
			});

			const bodyLogoutRes = await logoutPostHandler({
				request: new Request('http://localhost/api/v1/auth/logout', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ refreshToken: mobileSess.refreshToken })
				}),
				locals: { requestId: 'req-lo-body', user: null, sessionId: null },
				cookies: { get: () => undefined, delete: () => {}, set: () => {} },
				getClientAddress: () => '10.123.2.1'
			} as never);
			expect(bodyLogoutRes.status).toBe(200);
			expect(await resolveAuthenticatedSession(mobileSess.accessToken)).toBeNull();

			// 2. Kompatibilitas klien lama: POST /api/v1/auth/logout tanpa body sama sekali -> 200 OK
			const emptyLogoutRes = await logoutPostHandler({
				request: new Request('http://localhost/api/v1/auth/logout', {
					method: 'POST'
				}),
				locals: { requestId: 'req-lo-empty', user: null, sessionId: null },
				cookies: { get: () => undefined, delete: () => {}, set: () => {} },
				getClientAddress: () => '10.123.2.1'
			} as never);
			expect(emptyLogoutRes.status).toBe(200);

			// 3. JSON rusak pada body POST /api/v1/auth/logout -> wajib 400 VALIDATION_ERROR
			const badJsonLogoutRes = await logoutPostHandler({
				request: new Request('http://localhost/api/v1/auth/logout', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: '{"refreshToken": "broken'
				}),
				locals: { requestId: 'req-lo-bad', user: null, sessionId: null },
				cookies: { get: () => undefined, delete: () => {}, set: () => {} },
				getClientAddress: () => '10.123.2.1'
			} as never);
			expect(badJsonLogoutRes.status).toBe(400);

			// 4. Logout menggunakan refreshToken pra-rotasi yang masih berada di recentCookieRefreshes (< 10 detik setelah refresh)
			const rotatedSess = await loginUser({
				email: user.email,
				password: plainPassword,
				deviceInfo: 'Web Browser',
				ip: '10.123.2.2'
			});
			const afterRefresh = await refreshUserSession({
				refreshToken: rotatedSess.refreshToken,
				deviceInfo: 'Web Browser',
				ip: '10.123.2.2'
			});
			// Logout masih membawa token lama (rotatedSess.refreshToken) -> wajib menemukan sesi lewat recentCookieRefreshes dan mencabutnya!
			await logoutUserSession({
				refreshToken: rotatedSess.refreshToken,
				ip: '10.123.2.2'
			});
			expect(await resolveAuthenticatedSession(afterRefresh.accessToken)).toBeNull();

			// 5. Balapan paralel Promise.allSettled([refreshUserSession, logoutUserSession]) sebanyak 5 putaran -> sesi WAJIB berakhir revoked!
			for (let round = 0; round < 5; round++) {
				const raceLogin = await loginUser({
					email: user.email,
					password: plainPassword,
					deviceInfo: `Race Device R${round}`,
					ip: '10.123.2.3'
				});

				const [refOutcome] = await Promise.allSettled([
					refreshUserSession({
						refreshToken: raceLogin.refreshToken,
						deviceInfo: `Race Device R${round}`,
						ip: '10.123.2.3'
					}),
					logoutUserSession({
						refreshToken: raceLogin.refreshToken,
						ip: '10.123.2.3'
					})
				]);

				const dbSession = await prisma.session.findUniqueOrThrow({
					where: { id: raceLogin.sessionId }
				});
				expect(dbSession.revokedAt).not.toBeNull();
				expect(await resolveAuthenticatedSession(raceLogin.accessToken)).toBeNull();

				if (refOutcome.status === 'fulfilled') {
					expect(await resolveAuthenticatedSession(refOutcome.value.accessToken)).toBeNull();
					await expect(
						refreshUserSession({
							refreshToken: refOutcome.value.refreshToken,
							deviceInfo: `Race Device R${round}`,
							ip: '10.123.2.3'
						})
					).rejects.toMatchObject({ code: 'UNAUTHENTICATED', status: 401 });
				}
			}
		});
	});

	describe('4. Hardening Rate Limiter (Batas Map 10.000, Sweep 1x/Menit, Kuota Per-IP, Anti-DoS Lockout) & getSafeClientIp (#7)', () => {
		it('membatasi ukuran Map maksimal 10.000 bucket dengan eviksi FIFO, membatasi sweep penuh maksimal 1 kali per menit, dan menyertakan Retry-After pada respons 429', () => {
			const baseNow = 2_000_000_000_000;
			sweepExpiredRateLimitBuckets(baseNow + 20 * 60 * 1000);

			// 1. Banjiri 10.500 kunci unik dalam jendela aktif -> ukuran Map tidak boleh pernah melampaui 10.000
			for (let i = 0; i < 10_500; i++) {
				recordFailedLoginAttempt(`flood-${i}@itam.local:198.51.100.${i % 250}`, baseNow + 1000);
			}
			expect(getRateLimitBucketCount()).toBeLessThanOrEqual(10_000);

			// 2. Majukan waktu sehingga entri lama sebenarnya sudah kedaluwarsa, tetapi < 60 detik sejak sweep terakhir:
			// sweep penuh TIDAK boleh langsung jalan di tiap request (throttled maks 1x/menit)
			const expiredShortTtlStart = baseNow + 30 * 60 * 1000;
			sweepExpiredRateLimitBuckets(expiredShortTtlStart); // set lastSweepAt = expiredShortTtlStart, Map kosong
			expect(getRateLimitBucketCount()).toBe(0);

			// Isi 250 entri pada t = expiredShortTtlStart - 14m50s (akan kedaluwarsa 10 detik setelah expiredShortTtlStart)
			const nearExpiryWriteTime = expiredShortTtlStart - (15 * 60 * 1000 - 10_000);
			for (let i = 0; i < 250; i++) {
				recordFailedLoginAttempt(`near-${i}@itam.local:203.0.113.1`, nearExpiryWriteTime);
			}
			// Reset penanda waktu sweep terakhir ke expiredShortTtlStart tanpa menghapus entri yang belum kedaluwarsa saat itu
			sweepExpiredRateLimitBuckets(expiredShortTtlStart);
			expect(getRateLimitBucketCount()).toBe(250);

			// 20 detik kemudian (entri sudah kedaluwarsa, tetapi baru 20 detik sejak sweep terakhir < 60 detik) -> sweep ditahan!
			recordFailedLoginAttempt(
				'probe-before-1min@itam.local:203.0.113.2',
				expiredShortTtlStart + 20_000
			);
			expect(getRateLimitBucketCount()).toBe(251);

			// 65 detik setelah sweep terakhir (>= 60 detik) -> sweep otomatis berjalan dan membersihkan seluruh 250 entri kedaluwarsa!
			recordFailedLoginAttempt(
				'probe-after-1min@itam.local:203.0.113.3',
				expiredShortTtlStart + 65_000
			);
			expect(getRateLimitBucketCount()).toBe(2);

			// Bersihkan Map
			sweepExpiredRateLimitBuckets(expiredShortTtlStart + 60 * 60 * 1000);

			// 3. getSafeClientIp tahan error dan fallback ke 'unknown'
			expect(
				getSafeClientIp({
					getClientAddress: () => {
						throw new Error('Address header missing');
					}
				})
			).toBe('unknown');
			expect(getSafeClientIp({ getClientAddress: () => ' 203.0.113.42 ' })).toBe('203.0.113.42');
		});

		it('mencegah penyerang dari IP lain mengunci akun Admin (isolasi IP+email), memblokir credential stuffing >20 percobaan per-IP, dan menangani balapan lockout Promise.all', async () => {
			const suffix = randomUUID().slice(0, 8);
			const adminTotp = generateTotpSecret(`rl-admin-${suffix}@itam.local`);
			const victimAdmin = await prisma.user.create({
				data: {
					name: `Victim Admin RL ${suffix}`,
					email: `rl-admin-${suffix}@itam.local`,
					passwordHash,
					role: 'ADMIN',
					isActive: true,
					mfaSecret: adminTotp.secret
				}
			});

			const attackerIp = `198.51.100.${Math.floor(Math.random() * 200) + 10}`;
			const officeAdminIp = `192.0.2.${Math.floor(Math.random() * 200) + 10}`;

			// A. Balapan paralel 8 percobaan gagal dari IP penyerang ke email Admin -> penyerang terkunci 429 + header Retry-After
			const attackerBurst = await Promise.allSettled(
				Array.from({ length: 8 }, () =>
					loginUser({
						email: victimAdmin.email,
						password: 'WrongAttackerPassword!',
						ip: attackerIp
					})
				)
			);
			expect(attackerBurst.every((r) => r.status === 'rejected')).toBe(true);

			let rateLimitedErr: unknown = null;
			try {
				await loginUser({
					email: victimAdmin.email,
					password: 'WrongAttackerPassword!',
					ip: attackerIp
				});
			} catch (err) {
				rateLimitedErr = err;
			}
			expect(rateLimitedErr).toMatchObject({ code: 'RATE_LIMITED', status: 429 });
			const rlHttpRes = toErrorResponse(rateLimitedErr);
			expect(rlHttpRes.status).toBe(429);
			expect(Number(rlHttpRes.headers.get('retry-after'))).toBeGreaterThan(0);

			// B. Admin yang sah tetap BISA login normal dari IP kantornya sendiri tanpa terkunci oleh ulah penyerang!
			const legitimateAdminLogin = await loginUser({
				email: victimAdmin.email,
				password: plainPassword,
				totpCode: makeTotpCode(adminTotp.secret),
				ip: officeAdminIp
			});
			expect(legitimateAdminLogin.user.id).toBe(victimAdmin.id);

			// C. Kuota per-IP: satu IP mencoba credential stuffing ke 20 email berbeda (masing-masing hanya 1x gagal) -> percobaan ke-21 dari IP tersebut wajib 429!
			const stuffingIp = `203.0.113.${Math.floor(Math.random() * 200) + 10}`;
			for (let i = 0; i < 20; i++) {
				await expect(
					loginUser({
						email: `nonexistent-stuff-${suffix}-${i}@itam.local`,
						password: 'GuessPassword123!',
						ip: stuffingIp
					})
				).rejects.toMatchObject({ code: 'UNAUTHENTICATED', status: 401 });
			}

			await expect(
				loginUser({
					email: `nonexistent-stuff-${suffix}-21@itam.local`,
					password: 'GuessPassword123!',
					ip: stuffingIp
				})
			).rejects.toMatchObject({ code: 'RATE_LIMITED', status: 429 });
		});
	});

	describe('5. Mapper DTO Terpusat Berbasis Peran (BORROWER, OFFICER, ADMIN) & Scan QR Offline via qrTokenHash (#9)', () => {
		const VALID_JPEG = Buffer.from([
			0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00,
			0x48, 0x00, 0x48, 0x00, 0x00, 0xff, 0xd9
		]);

		const SENSITIVE_EVIDENCE_KEYS = [
			'riskLevel',
			'riskReasons',
			'clockSkewSec',
			'rawClockSkewSec',
			'offlineDelaySec',
			'latitude',
			'longitude',
			'accuracyM',
			'distanceToLocationM',
			'isMockLocation',
			'imageKey'
		] as const;

		function expectEvidenceRedactedForNonAdmin(ev: Record<string, unknown>) {
			expect(ev.id).toBeTruthy();
			for (const key of SENSITIVE_EVIDENCE_KEYS) {
				expect(ev).not.toHaveProperty(key);
			}
		}

		function expectEvidenceFullForAdmin(ev: Record<string, unknown>) {
			expect(ev).toHaveProperty('riskLevel');
			expect(ev).toHaveProperty('riskReasons');
			expect(ev).toHaveProperty('clockSkewSec');
			expect(ev).toHaveProperty('latitude');
			expect(ev).toHaveProperty('longitude');
		}

		it('menyembunyikan qrToken, qrSvg, dan riwayat peminjam lain dari BORROWER & OFFICER pada endpoint aset namun tetap mendukung scan QR offline via qrTokenHash SHA-256', async () => {
			// Verifikasi kesesuaian sha256Hex murni dengan node:crypto
			for (const sample of ['', 'abc', 'qr-token-rahasia-144bit-xyz_987']) {
				expect(sha256Hex(sample)).toBe(createHash('sha256').update(sample).digest('hex'));
			}

			const suffix = randomUUID().slice(0, 8);
			const [uAdmin, uOfficer, uBor1, uBor2] = await Promise.all([
				prisma.user.create({
					data: {
						name: `Admin DTO ${suffix}`,
						email: `dto-adm-${suffix}@itam.local`,
						passwordHash,
						role: 'ADMIN',
						isActive: true,
						mfaSecret: generateTotpSecret(`dto-adm-${suffix}@itam.local`).secret
					}
				}),
				prisma.user.create({
					data: {
						name: `Officer DTO ${suffix}`,
						email: `dto-off-${suffix}@itam.local`,
						passwordHash,
						role: 'OFFICER',
						isActive: true
					}
				}),
				prisma.user.create({
					data: {
						name: `Borrower1 DTO ${suffix}`,
						email: `dto-b1-${suffix}@itam.local`,
						passwordHash,
						role: 'BORROWER',
						isActive: true
					}
				}),
				prisma.user.create({
					data: {
						name: `Borrower2 DTO ${suffix}`,
						email: `dto-b2-${suffix}@itam.local`,
						passwordHash,
						role: 'BORROWER',
						isActive: true
					}
				})
			]);

			const adminActor: PolicyUser = { id: uAdmin.id, role: 'ADMIN', isActive: true };
			const officerActor: PolicyUser = { id: uOfficer.id, role: 'OFFICER', isActive: true };
			const bor1Actor: PolicyUser = { id: uBor1.id, role: 'BORROWER', isActive: true };
			const bor2Actor: PolicyUser = { id: uBor2.id, role: 'BORROWER', isActive: true };

			const cat = await prisma.category.create({
				data: { name: `Kategori DTO ${suffix}`, requiresApproval: false }
			});
			const secretQrToken = `qr-secret-dto-${randomUUID()}`;
			const asset = await prisma.asset.create({
				data: {
					code: `AST-DTO-${suffix.toUpperCase()}`,
					qrToken: secretQrToken,
					name: 'MacBook Pro Uji Redaksi DTO #9',
					categoryId: cat.id,
					status: 'BORROWED'
				}
			});

			// Buat 1 riwayat pinjaman masa lalu oleh Borrower 1 (COMPLETED) dan 1 pinjaman aktif oleh Borrower 1 (ACTIVE)
			const pastLoan = await prisma.loan.create({
				data: {
					borrowerId: uBor1.id,
					createdById: uBor1.id,
					purpose: 'Riwayat Rahasia Masa Lalu Borrower 1',
					expectedReturnAt: new Date(Date.now() - 86400_000),
					status: 'COMPLETED',
					completedAt: new Date(Date.now() - 43200_000),
					items: {
						create: [
							{
								assetId: asset.id,
								returnedAt: new Date(Date.now() - 43200_000),
								returnCondition: 'NORMAL'
							}
						]
					}
				}
			});
			expect(pastLoan.id).toBeTruthy();

			const activeLoan = await prisma.loan.create({
				data: {
					borrowerId: uBor1.id,
					createdById: uBor1.id,
					purpose: 'Keperluan Internal Aktif Borrower 1',
					expectedReturnAt: new Date(Date.now() + 86400_000),
					status: 'ACTIVE',
					items: {
						create: [{ assetId: asset.id, returnedAt: null }]
					}
				}
			});

			try {
				// 1. GET /api/v1/assets per peran (BORROWER, OFFICER, ADMIN)
				for (const nonAdmin of [bor2Actor, officerActor]) {
					const listRes = await getAssetsHandler({
						url: new URL(`http://localhost/api/v1/assets?search=${encodeURIComponent(asset.code)}`),
						locals: { requestId: 'req-list-dto', user: nonAdmin, sessionId: 'sid' }
					} as never);
					expect(listRes.status).toBe(200);
					const listBody = await listRes.json();
					const found = listBody.items.find((i: { id: string }) => i.id === asset.id);
					expect(found).toBeDefined();
					expect(found).not.toHaveProperty('qrToken');
					expect(found.qrTokenHash).toBe(sha256Hex(secretQrToken));

					// Pastikan hasil cache tanpa qrToken tetap dapat dicari secara offline saat kamera memindai QR asli!
					clearCachedAssets();
					saveCachedAssetsList([found]);
					const offlineHit = findCachedAssetByCodeOrQr(secretQrToken);
					expect(offlineHit).not.toBeNull();
					expect(offlineHit?.asset.code).toBe(asset.code);
					expect(offlineHit?.asset.qrToken ?? null).toBeNull();
				}

				const adminListRes = await getAssetsHandler({
					url: new URL(`http://localhost/api/v1/assets?search=${encodeURIComponent(asset.code)}`),
					locals: { requestId: 'req-list-adm', user: adminActor, sessionId: 'sid' }
				} as never);
				const adminListBody = await adminListRes.json();
				const adminFound = adminListBody.items.find((i: { id: string }) => i.id === asset.id);
				expect(adminFound.qrToken).toBe(secretQrToken);
				expect(adminFound.qrTokenHash).toBe(sha256Hex(secretQrToken));

				// 2. GET /api/v1/assets/:id per peran (BORROWER, OFFICER, ADMIN)
				for (const nonAdmin of [bor2Actor, officerActor]) {
					const detailRes = await getAssetByIdHandler({
						params: { id: asset.id },
						locals: { requestId: 'req-det-dto', user: nonAdmin, sessionId: 'sid' }
					} as never);
					expect(detailRes.status).toBe(200);
					const detailBody = await detailRes.json();
					expect(detailBody.asset).not.toHaveProperty('qrToken');
					expect(detailBody.asset).not.toHaveProperty('qrSvg');
					expect(detailBody.asset).not.toHaveProperty('loanItems');
					expect(JSON.stringify(detailBody)).not.toContain('Riwayat Rahasia Masa Lalu Borrower 1');
					expect(JSON.stringify(detailBody)).not.toContain(uBor1.email);
				}

				const adminDetailRes = await getAssetByIdHandler({
					params: { id: asset.id },
					locals: { requestId: 'req-det-adm', user: adminActor, sessionId: 'sid' }
				} as never);
				const adminDetailBody = await adminDetailRes.json();
				expect(adminDetailBody.asset.qrToken).toBe(secretQrToken);
				expect(adminDetailBody.asset.qrSvg).toContain('<svg');
				expect(adminDetailBody.asset.loanItems.length).toBeGreaterThanOrEqual(2);

				// 3. GET /api/v1/assets/by-code/:code untuk BORROWER lain (bukan pemegang) tidak membocorkan detail activeLoanItem peminjam aktif
				const scanOtherBorRes = await getAssetByCodeHandler({
					params: { code: asset.code },
					locals: { requestId: 'req-scan-other', user: bor2Actor, sessionId: 'sid' }
				} as never);
				const scanOtherBorBody = await scanOtherBorRes.json();
				expect(scanOtherBorBody.currentHolder).toBe(uBor1.name);
				expect(scanOtherBorBody.activeLoanItem).toBeNull();
				expect(JSON.stringify(scanOtherBorBody)).not.toContain(
					'Keperluan Internal Aktif Borrower 1'
				);

				// Pemegang sendiri (bor1Actor) & petugas (officerActor) tetap menerima activeLoanItem untuk keperluan pengembalian
				for (const authorizedReturner of [bor1Actor, officerActor]) {
					const scanAuthRes = await getAssetByCodeHandler({
						params: { code: asset.code },
						locals: { requestId: 'req-scan-auth', user: authorizedReturner, sessionId: 'sid' }
					} as never);
					const scanAuthBody = await scanAuthRes.json();
					expect(scanAuthBody.asset).not.toHaveProperty('qrToken');
					expect(scanAuthBody.asset.qrTokenHash).toBe(sha256Hex(secretQrToken));
					expect(scanAuthBody.activeLoanItem?.loanId).toBe(activeLoan.id);

					// Verifikasi GET /api/v1/assets/by-qr/:qrToken + cache scanMap offline via qrTokenHash
					const scanQrRes = await getAssetByQrHandler({
						params: { qrToken: secretQrToken },
						locals: { requestId: 'req-scan-qr', user: authorizedReturner, sessionId: 'sid' }
					} as never);
					expect(scanQrRes.status).toBe(200);
					const scanQrBody = await scanQrRes.json();
					expect(scanQrBody.asset).not.toHaveProperty('qrToken');
					expect(scanQrBody.asset.qrTokenHash).toBe(sha256Hex(secretQrToken));

					clearCachedAssets();
					saveCachedAssetScanPayload(scanQrBody);
					const scanMapOfflineHit = findCachedAssetByCodeOrQr(secretQrToken);
					expect(scanMapOfflineHit).not.toBeNull();
					expect(scanMapOfflineHit?.asset.code).toBe(asset.code);
					expect(scanMapOfflineHit?.activeLoanItem?.loanId).toBe(activeLoan.id);
				}

				const scanAdminQrRes = await getAssetByQrHandler({
					params: { qrToken: secretQrToken },
					locals: { requestId: 'req-scan-qr-adm', user: adminActor, sessionId: 'sid' }
				} as never);
				const scanAdminQrBody = await scanAdminQrRes.json();
				expect(scanAdminQrBody.asset.qrToken).toBe(secretQrToken);
				expect(scanAdminQrBody.asset.qrTokenHash).toBe(sha256Hex(secretQrToken));
			} finally {
				await prisma.loanItem.updateMany({
					where: { loanId: activeLoan.id },
					data: { returnedAt: new Date(), returnCondition: 'NORMAL' }
				});
				await prisma.loan.update({
					where: { id: activeLoan.id },
					data: { status: 'COMPLETED', completedAt: new Date() }
				});
				await prisma.asset.update({
					where: { id: asset.id },
					data: { status: 'AVAILABLE' }
				});
			}
		});

		it('menyembunyikan riskLevel, riskReasons, clockSkewSec, GPS presisi, dan imageKey dari BORROWER & OFFICER namun menampilkannya penuh untuk ADMIN di seluruh endpoint evidence, loans, return, dan handovers', async () => {
			const suffix = randomUUID().slice(0, 8);
			const [uAdmin, uOfficer, uBorrower, uReceiver] = await Promise.all([
				prisma.user.create({
					data: {
						name: `Admin EvDTO ${suffix}`,
						email: `ev-adm-${suffix}@itam.local`,
						passwordHash,
						role: 'ADMIN',
						isActive: true,
						mfaSecret: generateTotpSecret(`ev-adm-${suffix}@itam.local`).secret
					}
				}),
				prisma.user.create({
					data: {
						name: `Officer EvDTO ${suffix}`,
						email: `ev-off-${suffix}@itam.local`,
						passwordHash,
						role: 'OFFICER',
						isActive: true
					}
				}),
				prisma.user.create({
					data: {
						name: `Borrower EvDTO ${suffix}`,
						email: `ev-bor-${suffix}@itam.local`,
						passwordHash,
						role: 'BORROWER',
						isActive: true
					}
				}),
				prisma.user.create({
					data: {
						name: `Receiver EvDTO ${suffix}`,
						email: `ev-rec-${suffix}@itam.local`,
						passwordHash,
						role: 'BORROWER',
						isActive: true
					}
				})
			]);

			const adminActor: PolicyUser = { id: uAdmin.id, role: 'ADMIN', isActive: true };
			const officerActor: PolicyUser = { id: uOfficer.id, role: 'OFFICER', isActive: true };
			const borrowerActor: PolicyUser = { id: uBorrower.id, role: 'BORROWER', isActive: true };
			const receiverActor: PolicyUser = { id: uReceiver.id, role: 'BORROWER', isActive: true };

			const [cat, loc] = await Promise.all([
				prisma.category.create({
					data: { name: `Kat EvDTO ${suffix}`, requiresApproval: false }
				}),
				prisma.location.create({
					data: {
						name: `Lok EvDTO ${suffix}`,
						latitude: -6.2,
						longitude: 106.8166,
						radiusM: 100,
						isActive: true
					}
				})
			]);

			const asset = await prisma.asset.create({
				data: {
					code: `AST-EVD-${suffix.toUpperCase()}`,
					qrToken: `qr-evd-${randomUUID()}`,
					name: 'Kamera Sony Uji Redaksi Evidence #9',
					categoryId: cat.id,
					homeLocationId: loc.id,
					status: 'AVAILABLE'
				}
			});

			async function uploadViaHttp(actor: PolicyUser, purpose: 'CHECKOUT' | 'RETURN' | 'HANDOVER') {
				const res = await postEvidenceHandler({
					request: new Request('http://localhost/api/v1/evidence', {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({
							purpose,
							captureSource: 'CAMERA',
							takenAtDevice: new Date().toISOString(),
							gpsAvailable: true,
							latitude: -6.20012,
							longitude: 106.81671,
							accuracyM: 9.5,
							isMockLocation: false,
							locationId: loc.id,
							imageBase64: VALID_JPEG.toString('base64')
						})
					}),
					locals: { requestId: 'req-ev-post', user: actor, sessionId: null },
					getClientAddress: () => '127.0.0.1'
				} as never);
				expect(res.status).toBe(201);
				return res.json();
			}

			// 1. POST /api/v1/evidence (BORROWER, OFFICER, ADMIN)
			const borCheckoutEvBody = await uploadViaHttp(borrowerActor, 'CHECKOUT');
			expectEvidenceRedactedForNonAdmin(borCheckoutEvBody.evidence);

			const offHandoverEvBody = await uploadViaHttp(officerActor, 'HANDOVER');
			expectEvidenceRedactedForNonAdmin(offHandoverEvBody.evidence);

			const admEvBody = await uploadViaHttp(adminActor, 'CHECKOUT');
			expectEvidenceFullForAdmin(admEvBody.evidence);

			// 2. GET /api/v1/evidence/:id (BORROWER pemilik, BORROWER lain -> 403, OFFICER, ADMIN)
			const getEvBorOwn = await getEvidenceByIdHandler({
				params: { id: borCheckoutEvBody.evidence.id },
				locals: { requestId: 'req-ev-b1', user: borrowerActor, sessionId: 'sid' }
			} as never);
			expect(getEvBorOwn.status).toBe(200);
			expectEvidenceRedactedForNonAdmin((await getEvBorOwn.json()).evidence);

			const getEvBorOther = await getEvidenceByIdHandler({
				params: { id: borCheckoutEvBody.evidence.id },
				locals: { requestId: 'req-ev-b2', user: receiverActor, sessionId: 'sid' }
			} as never);
			expect(getEvBorOther.status).toBe(403);

			const getEvOff = await getEvidenceByIdHandler({
				params: { id: borCheckoutEvBody.evidence.id },
				locals: { requestId: 'req-ev-off', user: officerActor, sessionId: 'sid' }
			} as never);
			expect(getEvOff.status).toBe(200);
			expectEvidenceRedactedForNonAdmin((await getEvOff.json()).evidence);

			const getEvAdm = await getEvidenceByIdHandler({
				params: { id: borCheckoutEvBody.evidence.id },
				locals: { requestId: 'req-ev-adm', user: adminActor, sessionId: 'sid' }
			} as never);
			expect(getEvAdm.status).toBe(200);
			expectEvidenceFullForAdmin((await getEvAdm.json()).evidence);

			// 3. POST /api/v1/loans (dibuat oleh OFFICER untuk BORROWER agar ketiga peran memiliki akses baca sah)
			const offCheckoutForBor = await uploadViaHttp(officerActor, 'CHECKOUT');
			const createLoanRes = await postLoanHandler({
				request: new Request('http://localhost/api/v1/loans', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						borrowerId: uBorrower.id,
						assetId: asset.id,
						evidenceId: offCheckoutForBor.evidence.id,
						purpose: 'Uji Redaksi Loan Lintas Peran #9',
						expectedReturnAt: new Date(Date.now() + 86400_000).toISOString()
					})
				}),
				locals: { requestId: 'req-loan-post', user: officerActor, sessionId: 'sid' },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(createLoanRes.status).toBe(201);
			const createdLoanBody = await createLoanRes.json();
			expect(createdLoanBody.loan.items[0].asset).not.toHaveProperty('qrToken');
			expectEvidenceRedactedForNonAdmin(createdLoanBody.loan.items[0].checkoutEvidence);

			const loanId = createdLoanBody.loan.id as string;
			const loanItemId = createdLoanBody.loan.items[0].id as string;

			// 4. GET /api/v1/loans & GET /api/v1/loans/:id untuk BORROWER, OFFICER, dan ADMIN
			for (const nonAdmin of [borrowerActor, officerActor]) {
				const listLoansRes = await getLoansHandler({
					url: new URL('http://localhost/api/v1/loans'),
					locals: { requestId: 'req-loans-list', user: nonAdmin, sessionId: 'sid' }
				} as never);
				const listLoansBody = await listLoansRes.json();
				const targetLoan = listLoansBody.items.find((l: { id: string }) => l.id === loanId);
				expect(targetLoan).toBeDefined();
				expect(targetLoan.items[0].asset).not.toHaveProperty('qrToken');
				expectEvidenceRedactedForNonAdmin(targetLoan.items[0].checkoutEvidence);

				const detailLoanRes = await getLoanByIdHandler({
					params: { id: loanId },
					locals: { requestId: 'req-loan-det', user: nonAdmin, sessionId: 'sid' }
				} as never);
				expect(detailLoanRes.status).toBe(200);
				const detailLoanBody = await detailLoanRes.json();
				expect(detailLoanBody.loan.items[0].asset).not.toHaveProperty('qrToken');
				expectEvidenceRedactedForNonAdmin(detailLoanBody.loan.items[0].checkoutEvidence);
			}

			// BORROWER lain yang tidak terkait ditolak 403 pada GET /api/v1/loans/:id
			const otherBorLoanRes = await getLoanByIdHandler({
				params: { id: loanId },
				locals: { requestId: 'req-loan-other', user: receiverActor, sessionId: 'sid' }
			} as never);
			expect(otherBorLoanRes.status).toBe(403);

			const admLoanDetRes = await getLoanByIdHandler({
				params: { id: loanId },
				locals: { requestId: 'req-loan-adm', user: adminActor, sessionId: 'sid' }
			} as never);
			const admLoanDetBody = await admLoanDetRes.json();
			expect(admLoanDetBody.loan.items[0].asset.qrToken).toBe(asset.qrToken);
			expectEvidenceFullForAdmin(admLoanDetBody.loan.items[0].checkoutEvidence);

			// 5. POST /api/v1/handovers, POST /api/v1/handovers/:id/confirm, & GET /api/v1/handovers per peran
			const createHoRes = await postHandoverHandler({
				request: new Request('http://localhost/api/v1/handovers', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						loanId,
						giverId: uOfficer.id,
						receiverId: uBorrower.id,
						evidenceId: offHandoverEvBody.evidence.id,
						autoConfirmGiver: true
					})
				}),
				locals: { requestId: 'req-ho-post', user: officerActor, sessionId: 'sid' },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(createHoRes.status).toBe(201);
			const createdHoBody = await createHoRes.json();
			expectEvidenceRedactedForNonAdmin(createdHoBody.handover.evidence);

			const confirmHoRes = await confirmHandoverHandler({
				params: { id: createdHoBody.handover.id },
				request: new Request(
					`http://localhost/api/v1/handovers/${createdHoBody.handover.id}/confirm`,
					{ method: 'POST' }
				),
				locals: { requestId: 'req-ho-conf', user: borrowerActor, sessionId: 'sid' },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(confirmHoRes.status).toBe(200);
			expectEvidenceRedactedForNonAdmin((await confirmHoRes.json()).handover.evidence);

			for (const nonAdmin of [borrowerActor, officerActor]) {
				const listHoRes = await getHandoversHandler({
					url: new URL(`http://localhost/api/v1/handovers?loanId=${loanId}`),
					locals: { requestId: 'req-ho-list', user: nonAdmin, sessionId: 'sid' }
				} as never);
				const listHoBody = await listHoRes.json();
				expectEvidenceRedactedForNonAdmin(listHoBody.items[0].evidence);
			}

			const admListHoRes = await getHandoversHandler({
				url: new URL(`http://localhost/api/v1/handovers?loanId=${loanId}`),
				locals: { requestId: 'req-ho-adm', user: adminActor, sessionId: 'sid' }
			} as never);
			expectEvidenceFullForAdmin((await admListHoRes.json()).items[0].evidence);

			// 6. POST /api/v1/loan-items/:id/return (BORROWER) -> tidak membocorkan qrToken maupun sinyal risiko Evidence
			const borReturnEvBody = await uploadViaHttp(borrowerActor, 'RETURN');
			const retRes = await returnLoanItemHandler({
				params: { id: loanItemId },
				request: new Request(`http://localhost/api/v1/loan-items/${loanItemId}/return`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						returnCondition: 'NORMAL',
						evidenceId: borReturnEvBody.evidence.id
					})
				}),
				locals: { requestId: 'req-ret-dto', user: borrowerActor, sessionId: 'sid' },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(retRes.status).toBe(200);
			const retBody = await retRes.json();
			expect(retBody.asset).not.toHaveProperty('qrToken');
			expect(retBody.loan.items[0].asset).not.toHaveProperty('qrToken');
			expectEvidenceRedactedForNonAdmin(retBody.loan.items[0].checkoutEvidence);
			expectEvidenceRedactedForNonAdmin(retBody.loan.items[0].returnEvidence);
		});

		it('menegakkan deny-by-default rekursif (0 key terlarang) untuk BORROWER & OFFICER di seluruh endpoint Asset, Loan, LoanItem, Evidence, Handover, Shift, dan /sync', async () => {
			const FORBIDDEN_KEYS_FOR_NON_ADMIN = new Set<string>([
				'qrToken',
				'qrSvg',
				'riskLevel',
				'riskReasons',
				'clockSkewSec',
				'rawClockSkewSec',
				'offlineDelaySec',
				'latitude',
				'longitude',
				'accuracyM',
				'distanceToLocationM',
				'isMockLocation',
				'imageKey'
			]);

			function collectForbiddenKeyPaths(node: unknown, currentPath = '$'): string[] {
				if (node === null || typeof node !== 'object') return [];
				if (Array.isArray(node)) {
					return node.flatMap((child, idx) =>
						collectForbiddenKeyPaths(child, `${currentPath}[${idx}]`)
					);
				}
				const hits: string[] = [];
				for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
					const childPath = `${currentPath}.${k}`;
					if (FORBIDDEN_KEYS_FOR_NON_ADMIN.has(k)) {
						hits.push(childPath);
					}
					hits.push(...collectForbiddenKeyPaths(v, childPath));
				}
				return hits;
			}

			function assertNoForbiddenKeysRecursive(endpointLabel: string, payload: unknown) {
				const found = collectForbiddenKeyPaths(payload);
				expect(found, `Kebocoran key terlarang pada ${endpointLabel}: ${found.join(', ')}`).toEqual(
					[]
				);
			}

			const suffix = randomUUID().slice(0, 8);
			const [uOfficer, uBorrower] = await Promise.all([
				prisma.user.create({
					data: {
						name: `Officer Deny ${suffix}`,
						email: `deny-off-${suffix}@itam.local`,
						passwordHash,
						role: 'OFFICER',
						isActive: true
					}
				}),
				prisma.user.create({
					data: {
						name: `Borrower Deny ${suffix}`,
						email: `deny-bor-${suffix}@itam.local`,
						passwordHash,
						role: 'BORROWER',
						isActive: true
					}
				})
			]);

			const officerActor: PolicyUser = { id: uOfficer.id, role: 'OFFICER', isActive: true };
			const borrowerActor: PolicyUser = { id: uBorrower.id, role: 'BORROWER', isActive: true };

			const [cat, loc] = await Promise.all([
				prisma.category.create({
					data: { name: `Kat Deny ${suffix}`, requiresApproval: false }
				}),
				prisma.location.create({
					data: {
						name: `Ruang Deny ${suffix}`,
						latitude: -6.2015,
						longitude: 106.8182,
						radiusM: 80,
						isActive: true
					}
				})
			]);

			const qr1 = `qr-deny-1-${randomUUID()}`;
			const qr2 = `qr-deny-2-${randomUUID()}`;
			const [asset1, asset2] = await Promise.all([
				prisma.asset.create({
					data: {
						code: `AST-D1-${suffix.toUpperCase()}`,
						qrToken: qr1,
						name: 'Asset Deny 1',
						categoryId: cat.id,
						homeLocationId: loc.id,
						status: 'AVAILABLE'
					}
				}),
				prisma.asset.create({
					data: {
						code: `AST-D2-${suffix.toUpperCase()}`,
						qrToken: qr2,
						name: 'Asset Deny 2',
						categoryId: cat.id,
						homeLocationId: loc.id,
						status: 'AVAILABLE'
					}
				})
			]);

			async function uploadWithLocation(
				actor: PolicyUser,
				purpose: 'CHECKOUT' | 'RETURN' | 'HANDOVER'
			) {
				const res = await postEvidenceHandler({
					request: new Request('http://localhost/api/v1/evidence', {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({
							purpose,
							captureSource: 'CAMERA',
							takenAtDevice: new Date().toISOString(),
							gpsAvailable: true,
							latitude: -6.2015,
							longitude: 106.8182,
							accuracyM: 12,
							isMockLocation: false,
							locationId: loc.id,
							mimeType: 'image/jpeg',
							imageBase64: VALID_JPEG.toString('base64')
						})
					}),
					locals: { requestId: `req-ev-${purpose}`, user: actor, sessionId: null },
					getClientAddress: () => '127.0.0.1'
				} as never);
				expect(res.status).toBe(201);
				const body = await res.json();
				assertNoForbiddenKeysRecursive(`POST /api/v1/evidence (${actor.role})`, body);
				return body.evidence.id as string;
			}

			// Endpoint khusus ADMIN wajib menolak BORROWER & OFFICER dengan 403
			for (const nonAdmin of [borrowerActor, officerActor]) {
				const dashRes = await getDashboardSummaryHandler({
					locals: { requestId: 'req-dash', user: nonAdmin, sessionId: 'sid' }
				} as never);
				expect(dashRes.status).toBe(403);

				const shiftsAdminRes = await getShiftsListHandler({
					url: new URL('http://localhost/api/v1/shifts'),
					locals: { requestId: 'req-shifts-adm', user: nonAdmin, sessionId: 'sid' }
				} as never);
				expect(shiftsAdminRes.status).toBe(403);
			}

			// 1. Endpoint Asset (list, detail, by-code, by-qr) untuk BORROWER & OFFICER
			for (const nonAdmin of [borrowerActor, officerActor]) {
				const r1 = await getAssetsHandler({
					url: new URL(`http://localhost/api/v1/assets?search=${encodeURIComponent(asset1.code)}`),
					locals: { requestId: 'req-a1', user: nonAdmin, sessionId: 'sid' }
				} as never);
				expect(r1.status).toBe(200);
				assertNoForbiddenKeysRecursive(`GET /api/v1/assets (${nonAdmin.role})`, await r1.json());

				const r2 = await getAssetByIdHandler({
					params: { id: asset1.id },
					locals: { requestId: 'req-a2', user: nonAdmin, sessionId: 'sid' }
				} as never);
				expect(r2.status).toBe(200);
				assertNoForbiddenKeysRecursive(
					`GET /api/v1/assets/:id (${nonAdmin.role})`,
					await r2.json()
				);

				const r3 = await getAssetByCodeHandler({
					params: { code: asset1.code },
					locals: { requestId: 'req-a3', user: nonAdmin, sessionId: 'sid' }
				} as never);
				expect(r3.status).toBe(200);
				assertNoForbiddenKeysRecursive(
					`GET /api/v1/assets/by-code/:code (${nonAdmin.role})`,
					await r3.json()
				);

				const r4 = await getAssetByQrHandler({
					params: { qrToken: qr1 },
					locals: { requestId: 'req-a4', user: nonAdmin, sessionId: 'sid' }
				} as never);
				expect(r4.status).toBe(200);
				assertNoForbiddenKeysRecursive(
					`GET /api/v1/assets/by-qr/:qrToken (${nonAdmin.role})`,
					await r4.json()
				);
			}

			// 2. Evidence GET, Loans POST/GET/detail, Handovers POST/confirm/GET, Return POST
			const checkoutEvId = await uploadWithLocation(officerActor, 'CHECKOUT');
			for (const nonAdmin of [officerActor]) {
				const evGetRes = await getEvidenceByIdHandler({
					params: { id: checkoutEvId },
					locals: { requestId: 'req-ev-get', user: nonAdmin, sessionId: 'sid' }
				} as never);
				expect(evGetRes.status).toBe(200);
				assertNoForbiddenKeysRecursive(
					`GET /api/v1/evidence/:id (${nonAdmin.role})`,
					await evGetRes.json()
				);
			}

			const loanPostRes = await postLoanHandler({
				request: new Request('http://localhost/api/v1/loans', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						borrowerId: uBorrower.id,
						purpose: 'Uji Deny-By-Default Rekursif',
						expectedReturnAt: new Date(Date.now() + 86400_000).toISOString(),
						items: [{ assetId: asset1.id, checkoutEvidenceId: checkoutEvId }]
					})
				}),
				locals: { requestId: 'req-loan-p', user: officerActor, sessionId: 'sid' },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(loanPostRes.status).toBe(201);
			const loanCreated = await loanPostRes.json();
			assertNoForbiddenKeysRecursive('POST /api/v1/loans (OFFICER)', loanCreated);

			for (const nonAdmin of [borrowerActor, officerActor]) {
				const lList = await getLoansHandler({
					url: new URL('http://localhost/api/v1/loans'),
					locals: { requestId: 'req-l-list', user: nonAdmin, sessionId: 'sid' }
				} as never);
				expect(lList.status).toBe(200);
				assertNoForbiddenKeysRecursive(`GET /api/v1/loans (${nonAdmin.role})`, await lList.json());

				const lDet = await getLoanByIdHandler({
					params: { id: loanCreated.loan.id },
					locals: { requestId: 'req-l-det', user: nonAdmin, sessionId: 'sid' }
				} as never);
				expect(lDet.status).toBe(200);
				assertNoForbiddenKeysRecursive(
					`GET /api/v1/loans/:id (${nonAdmin.role})`,
					await lDet.json()
				);
			}

			const hoEvId = await uploadWithLocation(officerActor, 'HANDOVER');
			const hoPostRes = await postHandoverHandler({
				request: new Request('http://localhost/api/v1/handovers', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						loanId: loanCreated.loan.id,
						giverId: uOfficer.id,
						receiverId: uBorrower.id,
						evidenceId: hoEvId,
						autoConfirmGiver: true
					})
				}),
				locals: { requestId: 'req-ho-p', user: officerActor, sessionId: 'sid' },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(hoPostRes.status).toBe(201);
			const hoCreated = await hoPostRes.json();
			assertNoForbiddenKeysRecursive('POST /api/v1/handovers (OFFICER)', hoCreated);

			const hoConfRes = await confirmHandoverHandler({
				params: { id: hoCreated.handover.id },
				request: new Request(`http://localhost/api/v1/handovers/${hoCreated.handover.id}/confirm`, {
					method: 'POST'
				}),
				locals: { requestId: 'req-ho-c', user: borrowerActor, sessionId: 'sid' },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(hoConfRes.status).toBe(200);
			assertNoForbiddenKeysRecursive(
				'POST /api/v1/handovers/:id/confirm (BORROWER)',
				await hoConfRes.json()
			);

			for (const nonAdmin of [borrowerActor, officerActor]) {
				const hoList = await getHandoversHandler({
					url: new URL(`http://localhost/api/v1/handovers?loanId=${loanCreated.loan.id}`),
					locals: { requestId: 'req-ho-l', user: nonAdmin, sessionId: 'sid' }
				} as never);
				expect(hoList.status).toBe(200);
				assertNoForbiddenKeysRecursive(
					`GET /api/v1/handovers (${nonAdmin.role})`,
					await hoList.json()
				);
			}

			// 3. Shift endpoints (open, current, close) untuk OFFICER
			const shOpenRes = await openShiftHandler({
				request: new Request('http://localhost/api/v1/shifts/open', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ note: 'Shift Uji Deny DTO' })
				}),
				locals: { requestId: 'req-sh-open', user: officerActor, sessionId: 'sid' },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(shOpenRes.status).toBe(201);
			const shOpened = await shOpenRes.json();
			assertNoForbiddenKeysRecursive('POST /api/v1/shifts/open (OFFICER)', shOpened);

			const shCurRes = await getCurrentShiftHandler({
				locals: { requestId: 'req-sh-cur', user: officerActor, sessionId: 'sid' }
			} as never);
			expect(shCurRes.status).toBe(200);
			const shCurrentBody = await shCurRes.json();
			assertNoForbiddenKeysRecursive('GET /api/v1/shifts/current (OFFICER)', shCurrentBody);

			// Kembalikan asset1 sebelum tutup shift
			const retEvId = await uploadWithLocation(borrowerActor, 'RETURN');
			const retRes = await returnLoanItemHandler({
				params: { id: loanCreated.loan.items[0].id },
				request: new Request(
					`http://localhost/api/v1/loan-items/${loanCreated.loan.items[0].id}/return`,
					{
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({ returnCondition: 'NORMAL', evidenceId: retEvId })
					}
				),
				locals: { requestId: 'req-ret-deny', user: borrowerActor, sessionId: 'sid' },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(retRes.status).toBe(200);
			assertNoForbiddenKeysRecursive(
				'POST /api/v1/loan-items/:id/return (BORROWER)',
				await retRes.json()
			);

			const closeReasons = (shCurrentBody.outstandingItems ?? []).map(
				(oi: { loanItemId: string; defaultResponsibleUserId: string }) => ({
					loanItemId: oi.loanItemId,
					reason: 'Masih dipakai operasional saat uji DTO',
					responsibleUserId: oi.defaultResponsibleUserId
				})
			);
			const shCloseRes = await closeShiftHandler({
				params: { id: shOpened.shift.id },
				request: new Request(`http://localhost/api/v1/shifts/${shOpened.shift.id}/close`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ items: closeReasons })
				}),
				locals: { requestId: 'req-sh-close', user: officerActor, sessionId: 'sid' },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(shCloseRes.status).toBe(200);
			assertNoForbiddenKeysRecursive(
				'POST /api/v1/shifts/:id/close (OFFICER)',
				await shCloseRes.json()
			);

			// 4. POST /api/v1/sync & GET /api/v1/sync (termasuk bila klien nakal menyisipkan key ekstra di payload)
			const syncEvId = await uploadWithLocation(borrowerActor, 'CHECKOUT');
			const syncOpId = randomUUID();
			const syncPostRes = await postSyncBatchHandler({
				request: new Request('http://localhost/api/v1/sync', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						operations: [
							{
								clientOpId: syncOpId,
								type: 'LOAN_CREATE',
								clientCreatedAt: new Date().toISOString(),
								payload: {
									assetId: asset2.id,
									purpose: 'Pinjam Sync Uji Deny DTO',
									expectedReturnAt: new Date(Date.now() + 86400_000).toISOString(),
									evidenceId: syncEvId,
									latitude: -6.2015,
									longitude: 106.8182
								}
							}
						]
					})
				}),
				locals: { requestId: 'req-sync-p', user: borrowerActor, sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(syncPostRes.status).toBe(200);
			const syncPostBody = await syncPostRes.json();
			assertNoForbiddenKeysRecursive('POST /api/v1/sync (BORROWER)', syncPostBody);

			const syncGetRes = await getSyncListHandler({
				url: new URL('http://localhost/api/v1/sync'),
				locals: { requestId: 'req-sync-g', user: borrowerActor, sessionId: 'sid' }
			} as never);
			expect(syncGetRes.status).toBe(200);
			assertNoForbiddenKeysRecursive('GET /api/v1/sync (BORROWER)', await syncGetRes.json());

			// Cleanup asset2 active loan agar tidak menjadi outstanding item pada tes shift lain
			await prisma.loanItem.updateMany({
				where: { assetId: asset2.id, returnedAt: null },
				data: { returnedAt: new Date(), returnCondition: 'NORMAL' }
			});
			await prisma.loan.updateMany({
				where: { clientOpId: syncOpId },
				data: { status: 'COMPLETED', completedAt: new Date() }
			});
			await prisma.asset.update({
				where: { id: asset2.id },
				data: { status: 'AVAILABLE' }
			});
		});

		it('memverifikasi vektor uji sha256.ts (0, 3, 55, 56, 63, 64, 65, 119, 120 byte, UTF-8 multibyte, & input panjang) terhadap node:crypto, prioritas crypto.subtle + fallback, serta entropi CSPRNG qrToken >= 128 bit', async () => {
			const vectors: Array<{ label: string; value: string; expectedByteLen?: number }> = [
				{ label: 'empty string (0B)', value: '', expectedByteLen: 0 },
				{ label: 'abc (3B)', value: 'abc', expectedByteLen: 3 },
				{
					label: '55 bytes (batas akhir 1 blok sebelum spill padding)',
					value: 'a'.repeat(55),
					expectedByteLen: 55
				},
				{
					label: '56 bytes (batas awal spill ke blok ke-2)',
					value: 'b'.repeat(56),
					expectedByteLen: 56
				},
				{ label: '63 bytes', value: 'c'.repeat(63), expectedByteLen: 63 },
				{ label: '64 bytes (tepat 1 blok penuh)', value: 'd'.repeat(64), expectedByteLen: 64 },
				{ label: '65 bytes (awal blok ke-2)', value: 'e'.repeat(65), expectedByteLen: 65 },
				{
					label: '119 bytes (batas akhir 2 blok sebelum spill padding)',
					value: 'f'.repeat(119),
					expectedByteLen: 119
				},
				{
					label: '120 bytes (batas awal spill ke blok ke-3)',
					value: 'g'.repeat(120),
					expectedByteLen: 120
				},
				{
					label: 'UTF-8 multibyte (2B, 3B, 4B surrogate pair)',
					value: 'Gudang Aset — Prüfungsgerät 🏢🔐📦 東京 𐍈'
				},
				{
					label: 'input panjang (>128 KB lintas >2000 blok)',
					value: 'Assetly-SHA256-LongStream!'.repeat(5042)
				}
			];

			for (const vec of vectors) {
				if (vec.expectedByteLen !== undefined) {
					expect(Buffer.byteLength(vec.value, 'utf8')).toBe(vec.expectedByteLen);
				}
				const expectedNodeHex = createHash('sha256').update(vec.value, 'utf8').digest('hex');

				// 1. Jalur fallback manual murni
				expect(sha256HexFallback(vec.value), `fallback mismatch on ${vec.label}`).toBe(
					expectedNodeHex
				);
				expect(
					await sha256HexAsync(vec.value, { subtle: null }),
					`subtle:null fallback mismatch on ${vec.label}`
				).toBe(expectedNodeHex);

				// 2. Jalur utama WebCrypto crypto.subtle
				expect(await sha256HexAsync(vec.value), `crypto.subtle mismatch on ${vec.label}`).toBe(
					expectedNodeHex
				);
			}

			// 3. Pastikan sha256HexAsync benar-benar memanggil crypto.subtle.digest bila tersedia,
			//    dan jatuh ke fallback manual bila subtle.digest melempar error
			let subtleCallCount = 0;
			const spiedSubtle: Pick<SubtleCrypto, 'digest'> = {
				async digest(algorithm, data) {
					subtleCallCount++;
					return globalThis.crypto.subtle.digest(algorithm, data);
				}
			};
			const sample = 'uji-prioritas-webcrypto-subtle';
			const expectedSampleHex = createHash('sha256').update(sample, 'utf8').digest('hex');
			expect(await sha256HexAsync(sample, { subtle: spiedSubtle })).toBe(expectedSampleHex);
			expect(subtleCallCount).toBe(1);

			const throwingSubtle: Pick<SubtleCrypto, 'digest'> = {
				async digest() {
					throw new Error('Insecure context simulated');
				}
			};
			expect(await sha256HexAsync(sample, { subtle: throwingSubtle })).toBe(expectedSampleHex);

			// 4. Verifikasi findCachedAssetByCodeOrQrAsync memakai jalur async WebCrypto dengan benar
			clearCachedAssets();
			const asyncQr = generateRandomQrToken();
			saveCachedAssetsList([
				{
					id: randomUUID(),
					code: 'AST-SUBTLE-01',
					qrTokenHash: await sha256HexAsync(asyncQr),
					name: 'Router Uji WebCrypto',
					status: 'AVAILABLE',
					serialNumber: null
				}
			]);
			const hitAsync = await findCachedAssetByCodeOrQrAsync(asyncQr);
			expect(hitAsync?.asset.code).toBe('AST-SUBTLE-01');

			// 5. Konfirmasi qrToken dibangkitkan dari CSPRNG >= 128 bit (18 byte = 144 bit -> 24 karakter base64url)
			const seenTokens = new Set<string>();
			for (let i = 0; i < 64; i++) {
				const token = generateRandomQrToken();
				expect(token).toMatch(/^[A-Za-z0-9_-]{24}$/);
				const decodedBytes = Buffer.from(token, 'base64url');
				expect(decodedBytes.byteLength * 8).toBeGreaterThanOrEqual(128);
				expect(decodedBytes.byteLength * 8).toBe(144);
				seenTokens.add(token);
			}
			expect(seenTokens.size).toBe(64);
		});
	});
});
