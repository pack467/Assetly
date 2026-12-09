import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import * as OTPAuth from 'otpauth';
import { prisma } from '../src/lib/server/db';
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
// @ts-expect-error modul skrip CLI ESM tanpa file deklarasi .d.ts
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
			recordFailedLoginAttempt('probe-before-1min@itam.local:203.0.113.2', expiredShortTtlStart + 20_000);
			expect(getRateLimitBucketCount()).toBe(251);

			// 65 detik setelah sweep terakhir (>= 60 detik) -> sweep otomatis berjalan dan membersihkan seluruh 250 entri kedaluwarsa!
			recordFailedLoginAttempt('probe-after-1min@itam.local:203.0.113.3', expiredShortTtlStart + 65_000);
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
});
