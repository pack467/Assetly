import { pathToFileURL } from 'node:url';
import { PrismaClient } from '@prisma/client';
import * as OTPAuth from 'otpauth';
import QRCode from 'qrcode';

if (typeof process.loadEnvFile === 'function') {
	try {
		process.loadEnvFile();
	} catch {
		// ignore
	}
}

const ISSUER = 'ITAM';

/**
 * @param {string} email
 */
function buildTotpSetup(email) {
	const secret = new OTPAuth.Secret({ size: 20 });
	const totp = new OTPAuth.TOTP({
		issuer: ISSUER,
		label: email,
		algorithm: 'SHA1',
		digits: 6,
		period: 30,
		secret
	});
	return {
		secret: secret.base32,
		uri: totp.toString()
	};
}

/**
 * Mendaftarkan mfaSecret TOTP untuk akun ADMIN yang belum memiliki TOTP (bootstrap aman sebelum/sesudah deploy #8).
 *
 * @param {{
 *   prismaClient?: PrismaClient;
 *   email?: string | null;
 *   allMissing?: boolean;
 *   force?: boolean;
 * }} [options]
 */
export async function enrollAdminTotp(options = {}) {
	const db = options.prismaClient ?? new PrismaClient();
	const ownsClient = !options.prismaClient;
	const targetEmail = options.email ? String(options.email).trim().toLowerCase() : null;
	const allMissing = Boolean(options.allMissing);
	const forceReplace = Boolean(options.force);

	if (!targetEmail && !allMissing) {
		throw new Error('Wajib menyertakan --email <admin@domain> atau --all-missing.');
	}

	try {
		const where = targetEmail
			? { email: targetEmail, role: /** @type {const} */ ('ADMIN') }
			: { role: /** @type {const} */ ('ADMIN'), isActive: true, mfaSecret: null };

		const admins = await db.user.findMany({ where });
		if (targetEmail && admins.length === 0) {
			throw new Error(`Akun ADMIN dengan email "${targetEmail}" tidak ditemukan.`);
		}

		const enrolled = [];

		for (const admin of admins) {
			if (admin.mfaSecret && !forceReplace) {
				continue;
			}

			const setup = buildTotpSetup(admin.email);
			const now = new Date();

			await db.$transaction(async (tx) => {
				await tx.user.update({
					where: { id: admin.id },
					data: {
						mfaSecret: setup.secret,
						lastTotpStep: null
					}
				});

				const revoked = await tx.session.updateMany({
					where: { userId: admin.id, revokedAt: null },
					data: { revokedAt: now }
				});

				await tx.auditLog.create({
					data: {
						actorId: admin.id,
						action: 'ADMIN_TOTP_BOOTSTRAPPED',
						entityType: 'User',
						entityId: admin.id,
						before: { hasTotp: Boolean(admin.mfaSecret) },
						after: {
							hasTotp: true,
							revokedSessionsCount: revoked.count
						}
					}
				});
			});

			enrolled.push({
				userId: admin.id,
				email: admin.email,
				secret: setup.secret,
				uri: setup.uri
			});
		}

		return { enrolled };
	} finally {
		if (ownsClient) {
			await db.$disconnect();
		}
	}
}

async function runCli() {
	const args = process.argv.slice(2);
	let email = null;
	let allMissing = false;
	let force = false;

	for (let i = 0; i < args.length; i++) {
		if (args[i] === '--email' && args[i + 1]) {
			email = args[i + 1];
			i++;
		} else if (args[i] === '--all-missing') {
			allMissing = true;
		} else if (args[i] === '--force') {
			force = true;
		}
	}

	const { enrolled } = await enrollAdminTotp({ email, allMissing, force });
	if (enrolled.length === 0) {
		console.log('Tidak ada akun ADMIN tanpa mfaSecret yang perlu di-bootstrap.');
		return;
	}

	for (const item of enrolled) {
		console.log(`\n=== TOTPTerdaftar untuk ADMIN: ${item.email} ===`);
		console.log(`Base32 Secret : ${item.secret}`);
		console.log(`OTPAuth URI   : ${item.uri}`);
		try {
			const asciiQr = await QRCode.toString(item.uri, { type: 'terminal', small: true });
			console.log(asciiQr);
		} catch {
			// Abaikan jika terminal QR gagal dirender
		}
	}
}

const isDirectExecution =
	process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
	runCli().catch((err) => {
		console.error(err instanceof Error ? err.message : err);
		process.exit(1);
	});
}
