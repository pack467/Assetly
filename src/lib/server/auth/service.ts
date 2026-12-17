import { lockUsers } from '$lib/server/locks';
import { prisma } from '$lib/server/db';
import { DEFAULT_TX_OPTIONS, writeAuditLog } from '$lib/server/audit';
import { assertCan, type PolicyUser } from '$lib/server/policy';
import { AppError } from '$lib/shared/errors';
import { verifyDummyPassword, verifyPassword } from './password';
import { assertLoginAllowed, clearPairLoginFailures, recordLoginFailure } from './rateLimit';
import {
	generateRefreshToken,
	hashRefreshToken,
	REFRESH_TOKEN_TTL_MS,
	signAccessToken,
	verifyAccessToken
} from './tokens';
import { verifyTotpCodeWithStep } from './totp';

export interface LoginParams {
	email: string;
	password: string;
	totpCode?: string;
	deviceInfo?: string;
	ip?: string;
}

export async function loginUser(params: LoginParams) {
	const normalizedEmail = params.email.trim().toLowerCase();
	const normalizedIp = params.ip?.trim() || 'unknown';

	assertLoginAllowed({ email: normalizedEmail, ip: normalizedIp });

	const user = await prisma.user.findUnique({
		where: { email: normalizedEmail }
	});

	if (!user || !user.isActive) {
		await verifyDummyPassword(params.password);
		recordLoginFailure({ email: normalizedEmail, ip: normalizedIp });
		throw new AppError('UNAUTHENTICATED', 'Email atau password salah.');
	}

	const validPassword = await verifyPassword(user.passwordHash, params.password);
	if (!validPassword) {
		recordLoginFailure({ email: normalizedEmail, ip: normalizedIp });
		throw new AppError('UNAUTHENTICATED', 'Email atau password salah.');
	}

	// BR-19 (#8): Akun ADMIN wajib memiliki mfaSecret (fail-closed) dan diverifikasi dengan anti-replay TOTP
	let matchedTotpStep: number | null = null;
	if (user.role === 'ADMIN') {
		if (!user.mfaSecret) {
			await writeAuditLog(prisma, {
				actorId: user.id,
				action: 'ADMIN_LOGIN_BLOCKED_NO_MFA',
				entityType: 'User',
				entityId: user.id,
				after: { email: user.email, reason: 'MISSING_MFA_SECRET' },
				ip: params.ip ?? null
			});
			throw new AppError(
				'FORBIDDEN',
				'Akun Administrator wajib mengaktifkan verifikasi dua langkah (TOTP) terlebih dahulu melalui skrip bootstrap server (BR-19).'
			);
		}

		if (!params.totpCode) {
			recordLoginFailure({ email: normalizedEmail, ip: normalizedIp });
			throw new AppError('UNAUTHENTICATED', 'Kode verifikasi dua langkah (TOTP) tidak valid.');
		}

		const totpCheck = verifyTotpCodeWithStep(user.mfaSecret, params.totpCode);
		if (!totpCheck.valid || totpCheck.matchedStep === null) {
			recordLoginFailure({ email: normalizedEmail, ip: normalizedIp });
			throw new AppError('UNAUTHENTICATED', 'Kode verifikasi dua langkah (TOTP) tidak valid.');
		}

		if (user.lastTotpStep !== null && user.lastTotpStep >= totpCheck.matchedStep) {
			recordLoginFailure({ email: normalizedEmail, ip: normalizedIp });
			throw new AppError(
				'UNAUTHENTICATED',
				'Kode verifikasi dua langkah (TOTP) sudah pernah digunakan. Silakan tunggu kode berikutnya.'
			);
		}

		matchedTotpStep = totpCheck.matchedStep;
	}

	const rawRefreshToken = generateRefreshToken();
	const refreshTokenHash = hashRefreshToken(rawRefreshToken);
	const now = new Date();
	const expiresAt = new Date(now.getTime() + REFRESH_TOKEN_TTL_MS);

	let session;
	try {
		session = await prisma.$transaction(async (tx) => {
			await lockUsers(tx, [user.id]);
			if (
				!(await tx.user.count({
					where: { id: user.id, isActive: true, role: user.role, passwordHash: user.passwordHash }
				}))
			)
				throw new AppError('UNAUTHENTICATED', 'Akun berubah. Silakan masuk kembali.');
			if (matchedTotpStep !== null) {
				const claimedStep = await tx.user.updateMany({
					where: {
						id: user.id,
						isActive: true,
						role: 'ADMIN',
						mfaSecret: user.mfaSecret,
						OR: [{ lastTotpStep: null }, { lastTotpStep: { lt: matchedTotpStep } }]
					},
					data: {
						lastTotpStep: matchedTotpStep
					}
				});

				if (claimedStep.count === 0) {
					throw new AppError(
						'UNAUTHENTICATED',
						'Kode verifikasi dua langkah (TOTP) sudah pernah digunakan. Silakan tunggu kode berikutnya.'
					);
				}
			}

			const createdSession = await tx.session.create({
				data: {
					userId: user.id,
					refreshTokenHash,
					deviceInfo: params.deviceInfo ?? null,
					createdAt: now,
					lastSeenAt: now,
					expiresAt
				}
			});

			await writeAuditLog(tx, {
				actorId: user.id,
				action: 'USER_LOGIN',
				entityType: 'Session',
				entityId: createdSession.id,
				after: {
					userId: user.id,
					deviceInfo: params.deviceInfo ?? null,
					expiresAt: expiresAt.toISOString()
				},
				ip: params.ip ?? null
			});

			return createdSession;
		}, DEFAULT_TX_OPTIONS);
	} catch (err) {
		if (err instanceof AppError && err.code === 'UNAUTHENTICATED') {
			recordLoginFailure({ email: normalizedEmail, ip: normalizedIp });
		}
		throw err;
	}

	clearPairLoginFailures({ email: normalizedEmail, ip: normalizedIp });

	const accessToken = await signAccessToken({
		sub: user.id,
		sid: session.id,
		role: user.role,
		email: user.email,
		name: user.name
	});

	return {
		accessToken,
		refreshToken: rawRefreshToken,
		sessionId: session.id,
		expiresAt,
		user: {
			id: user.id,
			name: user.name,
			email: user.email,
			role: user.role,
			isActive: user.isActive
		}
	};
}

async function executeAtomicSessionRefreshRotation(params: {
	refreshToken: string;
	deviceInfo?: string;
	ip?: string;
}) {
	const currentHash = hashRefreshToken(params.refreshToken);

	const existingSession = await prisma.session.findUnique({
		where: { refreshTokenHash: currentHash },
		include: { user: true }
	});

	if (
		!existingSession ||
		existingSession.revokedAt !== null ||
		existingSession.expiresAt <= new Date() ||
		!existingSession.user.isActive
	) {
		throw new AppError('UNAUTHENTICATED', 'Sesi tidak valid atau telah dicabut.');
	}

	const newRawRefreshToken = generateRefreshToken();
	const newRefreshTokenHash = hashRefreshToken(newRawRefreshToken);
	const now = new Date();
	const newExpiresAt = new Date(now.getTime() + REFRESH_TOKEN_TTL_MS);

	await prisma.$transaction(async (tx) => {
		const claimed = await tx.session.updateMany({
			where: {
				id: existingSession.id,
				refreshTokenHash: currentHash,
				revokedAt: null,
				expiresAt: { gt: now }
			},
			data: {
				refreshTokenHash: newRefreshTokenHash,
				lastSeenAt: now,
				expiresAt: newExpiresAt,
				...(params.deviceInfo ? { deviceInfo: params.deviceInfo } : {})
			}
		});

		if (claimed.count === 0) {
			throw new AppError('UNAUTHENTICATED', 'Sesi tidak valid atau refresh token sudah digunakan.');
		}

		await writeAuditLog(tx, {
			actorId: existingSession.userId,
			action: 'SESSION_REFRESHED',
			entityType: 'Session',
			entityId: existingSession.id,
			after: {
				expiresAt: newExpiresAt.toISOString()
			},
			ip: params.ip ?? null
		});
	}, DEFAULT_TX_OPTIONS);

	const user = existingSession.user;
	const accessToken = await signAccessToken({
		sub: user.id,
		sid: existingSession.id,
		role: user.role,
		email: user.email,
		name: user.name
	});

	return {
		accessToken,
		refreshToken: newRawRefreshToken,
		sessionId: existingSession.id,
		expiresAt: newExpiresAt,
		user: {
			id: user.id,
			name: user.name,
			email: user.email,
			role: user.role,
			isActive: user.isActive
		}
	};
}

const REFRESH_GRACE_MS = 10_000; // 10 detik toleransi untuk request paralel & retry koneksi terputus (#6, #8)
const MAX_RECENT_REFRESH_ENTRIES = 2_000;

type RefreshSessionResult = Awaited<ReturnType<typeof executeAtomicSessionRefreshRotation>>;

const inFlightRefreshes = new Map<string, Promise<RefreshSessionResult>>();
const inFlightByTokenHash = new Map<string, Set<Promise<RefreshSessionResult>>>();
const recentCookieRefreshes = new Map<
	string,
	{ result: RefreshSessionResult; deviceKey: string; expiresGraceAtMs: number }
>();

function buildRefreshDeviceKey(params: { ip?: string; deviceInfo?: string }): string {
	return `${params.ip ?? ''}|${params.deviceInfo ?? ''}`;
}

function sweepExpiredCookieRefreshGrace(nowMs = Date.now()) {
	for (const [hash, entry] of recentCookieRefreshes.entries()) {
		if (entry.expiresGraceAtMs <= nowMs) {
			recentCookieRefreshes.delete(hash);
		}
	}
}

function saveRecentRefreshGrace(
	oldHash: string,
	entry: { result: RefreshSessionResult; deviceKey: string; expiresGraceAtMs: number }
) {
	if (recentCookieRefreshes.size >= MAX_RECENT_REFRESH_ENTRIES) {
		sweepExpiredCookieRefreshGrace();
		while (recentCookieRefreshes.size >= MAX_RECENT_REFRESH_ENTRIES) {
			const oldestKey = recentCookieRefreshes.keys().next().value;
			if (oldestKey === undefined) break;
			recentCookieRefreshes.delete(oldestKey);
		}
	}
	recentCookieRefreshes.set(oldHash, entry);
}

export function clearCookieRefreshGraceForSession(sessionId: string) {
	for (const [hash, entry] of recentCookieRefreshes.entries()) {
		if (entry.result.sessionId === sessionId) {
			recentCookieRefreshes.delete(hash);
		}
	}
}

export function clearRefreshGraceForUser(userId: string) {
	for (const [hash, entry] of recentCookieRefreshes.entries()) {
		if (entry.result.user.id === userId) {
			recentCookieRefreshes.delete(hash);
		}
	}
}

export async function refreshUserSession(params: {
	refreshToken: string;
	deviceInfo?: string;
	ip?: string;
}): Promise<RefreshSessionResult> {
	const currentHash = hashRefreshToken(params.refreshToken);
	const deviceKey = buildRefreshDeviceKey(params);
	const flightKey = `${currentHash}|${deviceKey}`;
	const nowMs = Date.now();
	sweepExpiredCookieRefreshGrace(nowMs);

	const cachedGrace = recentCookieRefreshes.get(currentHash);
	if (cachedGrace && cachedGrace.expiresGraceAtMs > nowMs) {
		if (cachedGrace.deviceKey !== deviceKey) {
			throw new AppError('UNAUTHENTICATED', 'Sesi tidak valid atau refresh token sudah digunakan.');
		}
		const stillValid = await resolveAuthenticatedSession(cachedGrace.result.accessToken);
		if (stillValid) {
			return cachedGrace.result;
		}
		recentCookieRefreshes.delete(currentHash);
		throw new AppError('UNAUTHENTICATED', 'Sesi tidak valid atau telah dicabut.');
	}

	let inFlight = inFlightRefreshes.get(flightKey);
	if (!inFlight) {
		const promise = executeAtomicSessionRefreshRotation(params)
			.then((result) => {
				saveRecentRefreshGrace(currentHash, {
					result,
					deviceKey,
					expiresGraceAtMs: Date.now() + REFRESH_GRACE_MS
				});
				return result;
			})
			.finally(() => {
				inFlightRefreshes.delete(flightKey);
				const setForHash = inFlightByTokenHash.get(currentHash);
				if (setForHash) {
					setForHash.delete(promise);
					if (setForHash.size === 0) {
						inFlightByTokenHash.delete(currentHash);
					}
				}
			});

		inFlight = promise;
		inFlightRefreshes.set(flightKey, promise);
		let setForHash = inFlightByTokenHash.get(currentHash);
		if (!setForHash) {
			setForHash = new Set();
			inFlightByTokenHash.set(currentHash, setForHash);
		}
		setForHash.add(promise);
	}

	const result = await inFlight;
	const stillActive = await resolveAuthenticatedSession(result.accessToken);
	if (!stillActive) {
		clearCookieRefreshGraceForSession(result.sessionId);
		throw new AppError('UNAUTHENTICATED', 'Sesi tidak valid atau telah dicabut.');
	}
	return result;
}

/**
 * Merotasi sesi berbasis cookie (Web Admin) dengan single-flight coalescing dan masa toleransi singkat
 * agar request paralel dari halaman yang sama saat access token kedaluwarsa tidak saling menggagalkan (#5).
 */
export async function refreshSessionFromCookie(params: {
	refreshToken: string;
	deviceInfo?: string;
	ip?: string;
}): Promise<RefreshSessionResult | null> {
	try {
		return await refreshUserSession(params);
	} catch {
		return null;
	}
}

export async function logoutUserSession(params: {
	sessionId?: string;
	actorId?: string;
	refreshToken?: string;
	ip?: string;
}) {
	const tokenHash = params.refreshToken ? hashRefreshToken(params.refreshToken) : null;
	let resolvedSessionIdFromGrace =
		params.sessionId ??
		(tokenHash ? recentCookieRefreshes.get(tokenHash)?.result.sessionId : undefined);

	if (tokenHash) {
		const activeFlights = inFlightByTokenHash.get(tokenHash);
		if (activeFlights && activeFlights.size > 0) {
			const settled = await Promise.allSettled(Array.from(activeFlights));
			for (const s of settled) {
				if (s.status === 'fulfilled' && !resolvedSessionIdFromGrace) {
					resolvedSessionIdFromGrace = s.value.sessionId;
				}
			}
		}
		if (!resolvedSessionIdFromGrace) {
			resolvedSessionIdFromGrace = recentCookieRefreshes.get(tokenHash)?.result.sessionId;
		}
	}

	if (resolvedSessionIdFromGrace) {
		clearCookieRefreshGraceForSession(resolvedSessionIdFromGrace);
	}

	const now = new Date();
	let revokedSessionId: string | null = null;

	await prisma.$transaction(async (tx) => {
		let existing = resolvedSessionIdFromGrace
			? await tx.session.findUnique({
					where: { id: resolvedSessionIdFromGrace }
				})
			: null;

		if (!existing && tokenHash) {
			existing = await tx.session.findUnique({
				where: { refreshTokenHash: tokenHash }
			});
			if (!existing) {
				const lateGraceId = recentCookieRefreshes.get(tokenHash)?.result.sessionId;
				if (lateGraceId) {
					existing = await tx.session.findUnique({
						where: { id: lateGraceId }
					});
				}
			}
		}

		if (!existing) return;

		revokedSessionId = existing.id;
		clearCookieRefreshGraceForSession(existing.id);
		if (existing.revokedAt !== null) return;

		await tx.session.update({
			where: { id: existing.id },
			data: { revokedAt: now }
		});

		await writeAuditLog(tx, {
			actorId: params.actorId ?? existing.userId,
			action: 'USER_LOGOUT',
			entityType: 'Session',
			entityId: existing.id,
			before: { revokedAt: existing.revokedAt },
			after: { revokedAt: now.toISOString() },
			ip: params.ip ?? null
		});
	}, DEFAULT_TX_OPTIONS);

	if (tokenHash) {
		recentCookieRefreshes.delete(tokenHash);
	}
	if (revokedSessionId) {
		clearCookieRefreshGraceForSession(revokedSessionId);
	}
}

export async function revokeSessionByAdmin(params: {
	actor: PolicyUser | null | undefined;
	targetSessionId: string;
	ip?: string;
}) {
	assertCan(params.actor, 'session:revoke');
	clearCookieRefreshGraceForSession(params.targetSessionId);
	const actor = params.actor;

	const existing = await prisma.session.findUnique({
		where: { id: params.targetSessionId }
	});

	if (!existing) {
		throw new AppError('NOT_FOUND', 'Sesi tidak ditemukan.');
	}

	const now = new Date();
	const updated = await prisma.$transaction(async (tx) => {
		const revoked = await tx.session.update({
			where: { id: params.targetSessionId },
			data: { revokedAt: now }
		});

		await writeAuditLog(tx, {
			actorId: actor.id,
			action: 'SESSION_REVOKED',
			entityType: 'Session',
			entityId: params.targetSessionId,
			before: { revokedAt: existing.revokedAt?.toISOString() ?? null },
			after: { revokedAt: now.toISOString(), targetUserId: existing.userId },
			ip: params.ip ?? null
		});

		return revoked;
	});

	return updated;
}

export async function resolveAuthenticatedSession(rawAccessToken: string | null | undefined) {
	if (!rawAccessToken) return null;

	const payload = await verifyAccessToken(rawAccessToken);
	if (!payload) return null;

	// Bagian 12: Pencabutan sesi oleh admin harus berlaku segera pada permintaan berikutnya
	const session = await prisma.session.findUnique({
		where: { id: payload.sid },
		include: { user: true }
	});

	if (
		!session ||
		session.revokedAt !== null ||
		session.expiresAt <= new Date() ||
		!session.user.isActive
	) {
		return null;
	}

	return {
		sessionId: session.id,
		user: {
			id: session.user.id,
			name: session.user.name,
			email: session.user.email,
			role: session.user.role,
			isActive: session.user.isActive
		}
	};
}

/**
 * Memperbarui Session.lastSeenAt ketika request terautentikasi (seperti /api/v1/sync atau /api/v1/evidence) berhasil.
 */
export async function touchSessionLastSeen(params: {
	sessionId?: string | null;
	userId?: string | null;
	at?: Date;
}): Promise<void> {
	const timestamp = params.at ?? new Date();
	if (params.sessionId) {
		await prisma.session.updateMany({
			where: {
				id: params.sessionId,
				revokedAt: null
			},
			data: {
				lastSeenAt: timestamp
			}
		});
		return;
	}

	if (params.userId) {
		await prisma.session.updateMany({
			where: {
				userId: params.userId,
				revokedAt: null
			},
			data: {
				lastSeenAt: timestamp
			}
		});
	}
}
