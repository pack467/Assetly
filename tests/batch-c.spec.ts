import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import * as OTPAuth from 'otpauth';
import { prisma } from '../src/lib/server/db';
import { hashPassword } from '../src/lib/server/auth/password';
import { generateTotpSecret } from '../src/lib/server/auth/totp';
import {
	loginUser,
	refreshUserSession,
	resolveAuthenticatedSession
} from '../src/lib/server/auth/service';
import { ACCESSTOKEN_COOKIE, REFRESHTOKEN_COOKIE } from '../src/lib/server/auth/tokens';
import { updateUser } from '../src/lib/server/services/userService';
import { PATCH as patchUserHandler } from '../src/routes/api/v1/users/[id]/+server';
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
});
