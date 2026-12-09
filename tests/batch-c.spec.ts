import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import * as OTPAuth from 'otpauth';
import { prisma } from '../src/lib/server/db';
import { hashPassword } from '../src/lib/server/auth/password';
import { generateTotpSecret } from '../src/lib/server/auth/totp';
import { loginUser } from '../src/lib/server/auth/service';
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
});
