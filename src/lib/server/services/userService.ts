import { lockAdmin, requireActiveMasters } from './cmdbService';
import { Prisma } from '@prisma/client';
import { prisma } from '$lib/server/db';
import { DEFAULT_TX_OPTIONS, writeAuditLog } from '$lib/server/audit';
import { lockGlobalGuard, lockUsers } from '$lib/server/locks';
import { assertCan, type PolicyUser } from '$lib/server/policy';
import { hashPassword } from '$lib/server/auth/password';
import { clearRefreshGraceForUser } from '$lib/server/auth/service';
import { generateTotpSecret } from '$lib/server/auth/totp';
import { AppError } from '$lib/shared/errors';
import type { z } from 'zod';
import type { createUserSchema, updateUserSchema } from '$lib/shared/schemas/master';

export async function listUsers(
	actor: PolicyUser | null | undefined,
	params: {
		page?: number;
		pageSize?: number;
		search?: string;
		role?: 'ADMIN' | 'OFFICER' | 'BORROWER';
		isActive?: boolean;
	} = {}
) {
	assertCan(actor, 'master:manage');

	const page = Math.max(1, params.page ?? 1);
	const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 20));
	const skip = (page - 1) * pageSize;

	const where = {
		...(params.role ? { role: params.role } : {}),
		...(params.isActive !== undefined ? { isActive: params.isActive } : {}),
		...(params.search
			? {
					OR: [
						{ name: { contains: params.search.trim(), mode: 'insensitive' as const } },
						{ email: { contains: params.search.trim(), mode: 'insensitive' as const } }
					]
				}
			: {})
	};

	const [total, users] = await Promise.all([
		prisma.user.count({ where }),
		prisma.user.findMany({
			where,
			orderBy: { createdAt: 'desc' },
			skip,
			take: pageSize,
			select: {
				id: true,
				name: true,
				email: true,
				role: true,
				isActive: true,
				departmentId: true,
				department: { select: { id: true, name: true } },
				mfaSecret: true,
				createdAt: true,
				updatedAt: true,
				_count: {
					select: {
						sessions: {
							where: {
								revokedAt: null,
								expiresAt: { gt: new Date() }
							}
						}
					}
				}
			}
		})
	]);

	return {
		items: users.map((u) => ({
			id: u.id,
			departmentId: u.departmentId,
			department: u.department,
			name: u.name,
			email: u.email,
			role: u.role,
			isActive: u.isActive,
			hasTotp: Boolean(u.mfaSecret),
			activeSessionCount: u._count.sessions,
			createdAt: u.createdAt,
			updatedAt: u.updatedAt
		})),
		pagination: {
			page,
			pageSize,
			total,
			totalPages: Math.max(1, Math.ceil(total / pageSize))
		}
	};
}

export async function createUser(
	actor: PolicyUser | null | undefined,
	input: z.infer<typeof createUserSchema>,
	ip?: string
) {
	assertCan(actor, 'master:manage');
	const adminActor = actor;

	const normalizedEmail = input.email.trim().toLowerCase();
	const existing = await prisma.user.findUnique({ where: { email: normalizedEmail } });
	if (existing) {
		throw new AppError('VALIDATION_ERROR', 'Email sudah terdaftar.', { field: 'email' });
	}

	const passwordHash = await hashPassword(input.password);

	// BR-19: Akun ADMIN wajib verifikasi dua langkah (TOTP)
	let totpSetup: { secret: string; uri: string } | null = null;
	if (input.role === 'ADMIN') {
		totpSetup = generateTotpSecret(normalizedEmail);
	}

	let created;
	try {
		created = await prisma.$transaction(async (tx) => {
			await lockAdmin(tx, actor.id);
			await requireActiveMasters(tx, input.departmentId);
			const user = await tx.user.create({
				data: {
					name: input.name.trim(),
					email: normalizedEmail,
					departmentId: input.departmentId,
					passwordHash,
					role: input.role,
					isActive: input.isActive ?? true,
					mfaSecret: totpSetup?.secret ?? null
				}
			});

			await writeAuditLog(tx, {
				actorId: adminActor.id,
				action: 'USER_CREATED',
				entityType: 'User',
				entityId: user.id,
				after: {
					id: user.id,
					name: user.name,
					email: user.email,
					role: user.role,
					isActive: user.isActive,
					departmentId: user.departmentId,
					hasTotp: Boolean(user.mfaSecret)
				},
				ip: ip ?? null
			});

			return user;
		}, DEFAULT_TX_OPTIONS);
	} catch (err) {
		if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
			throw new AppError('VALIDATION_ERROR', 'Email sudah terdaftar.', { field: 'email' });
		}
		throw err;
	}

	return {
		user: {
			id: created.id,
			name: created.name,
			email: created.email,
			role: created.role,
			isActive: created.isActive,
			departmentId: created.departmentId,
			hasTotp: Boolean(created.mfaSecret),
			createdAt: created.createdAt
		},
		...(totpSetup ? { totpSetup } : {})
	};
}

export async function updateUser(
	actor: PolicyUser | null | undefined,
	userId: string,
	input: z.infer<typeof updateUserSchema>,
	ip?: string
) {
	assertCan(actor, 'master:manage');
	const adminActor = actor;

	const existing = await prisma.user.findUnique({ where: { id: userId } });
	if (!existing) {
		throw new AppError('NOT_FOUND', 'Pengguna tidak ditemukan.');
	}

	// #3: Admin tidak boleh menonaktifkan atau menurunkan peran (role) akunnya sendiri
	if (adminActor.id === userId) {
		if (input.isActive === false) {
			throw new AppError(
				'VALIDATION_ERROR',
				'Anda tidak dapat menonaktifkan akun Admin Anda sendiri.',
				{ field: 'isActive' }
			);
		}
		if (input.role !== undefined && input.role !== 'ADMIN') {
			throw new AppError(
				'VALIDATION_ERROR',
				'Anda tidak dapat menurunkan peran (role) akun Admin Anda sendiri.',
				{ field: 'role' }
			);
		}
	}

	const nextRole = input.role ?? existing.role;
	let totpSetup: { secret: string; uri: string } | null = null;
	if (input.regenerateTotp || (nextRole === 'ADMIN' && !existing.mfaSecret)) {
		totpSetup = generateTotpSecret(existing.email);
	}

	const passwordHash = input.password ? await hashPassword(input.password) : undefined;
	let sessionsWereRevoked = false;

	const updated = await prisma.$transaction(async (tx) => {
		// Kunci global guard (L1) diikuti kunci user terkait dalam urutan ASC baku (L2) (#12, #13)
		await lockGlobalGuard(tx, 'user_last_admin_guard');
		await lockUsers(tx, [adminActor.id, userId]);

		const freshTarget = await tx.user.findUnique({ where: { id: userId } });
		if (!freshTarget) {
			throw new AppError('NOT_FOUND', 'Pengguna tidak ditemukan.');
		}

		// Pastikan pelaku masih aktif dan berhak mengelola user bila ada aksi paralel antar-admin
		const freshActor = await tx.user.findUnique({
			where: { id: adminActor.id },
			select: { id: true, role: true, isActive: true }
		});
		if (!freshActor || !freshActor.isActive || freshActor.role !== 'ADMIN') {
			throw new AppError('FORBIDDEN', 'Akun Admin pelaku sudah tidak aktif atau tidak berwenang.');
		}

		if (input.departmentId !== freshTarget.departmentId)
			await requireActiveMasters(tx, input.departmentId);
		const effectiveRole = input.role ?? freshTarget.role;
		const effectiveIsActive = input.isActive ?? freshTarget.isActive;

		// BR-16 & 2C-1 §4.2: Periksa barang aktif (LoanItem sementara maupun AssetAssignment custody termasuk IN_SERVICE / READY_FOR_HANDOFF) di dalam transaksi setelah lockUsers
		if (effectiveIsActive === false && freshTarget.isActive === true) {
			const [activePersonalSeats, activeLoanItemsCount, activeCustodyCount] = await Promise.all([
				tx.licenseSeatAssignment.count({ where: { userId, releasedAt: null } }),
				tx.loanItem.count({
					where: {
						returnedAt: null,
						asset: {
							status: { notIn: ['LOST', 'RETIRED'] }
						},
						loan: {
							borrowerId: userId,
							status: { in: ['ACTIVE', 'PENDING_APPROVAL'] }
						}
					}
				}),
				tx.assetAssignment.count({
					where: {
						employeeId: userId,
						endedAt: null
					}
				})
			]);

			if (activeLoanItemsCount > 0 || activeCustodyCount > 0 || activePersonalSeats > 0) {
				throw new AppError(
					'USER_HOLDS_ASSETS',
					'Pengguna tidak boleh dinonaktifkan selama masih memegang pinjaman, alokasi tetap atau seat lisensi aktif.',
					{
						activeLoanItemsCount,
						activeCustodyCount
					}
				);
			}
		}

		// Cegah shift OPEN menggantung saat petugas dinonaktifkan atau diturunkan menjadi BORROWER (#13)
		if (
			(effectiveIsActive === false && freshTarget.isActive === true) ||
			(effectiveRole === 'BORROWER' && freshTarget.role !== 'BORROWER')
		) {
			const openShiftsCount = await tx.shift.count({
				where: {
					userId,
					status: 'OPEN'
				}
			});
			if (openShiftsCount > 0) {
				throw new AppError(
					'INVALID_STATUS_TRANSITION',
					'Pengguna tidak boleh dinonaktifkan atau diturunkan menjadi peminjam selama masih memiliki shift terbuka.',
					{ openShiftsCount },
					409
				);
			}
		}

		const wasActiveAdmin = freshTarget.role === 'ADMIN' && freshTarget.isActive;
		const willRemainActiveAdmin = effectiveRole === 'ADMIN' && effectiveIsActive;

		if (wasActiveAdmin && !willRemainActiveAdmin) {
			const remainingActiveAdmins = await tx.user.count({
				where: {
					id: { not: userId },
					role: 'ADMIN',
					isActive: true
				}
			});
			if (remainingActiveAdmins < 1) {
				throw new AppError(
					'VALIDATION_ERROR',
					'Sistem wajib menyisakan minimal satu akun ADMIN yang aktif.',
					{ field: input.isActive === false ? 'isActive' : 'role' }
				);
			}
		}

		// Pastikan akun ber-role ADMIN selalu memiliki mfaSecret (fail-closed BR-19, #8)
		const effectiveTotpSetup =
			totpSetup ??
			(effectiveRole === 'ADMIN' && !freshTarget.mfaSecret
				? generateTotpSecret(freshTarget.email)
				: null);
		totpSetup = effectiveTotpSetup;

		const shouldRevokeAllSessions =
			Boolean(passwordHash) ||
			Boolean(effectiveTotpSetup) ||
			effectiveRole !== freshTarget.role ||
			(effectiveIsActive === false && freshTarget.isActive === true);

		let user;
		try {
			user = await tx.user.update({
				where: { id: userId },
				data: {
					departmentId: input.departmentId,
					...(input.name !== undefined ? { name: input.name.trim() } : {}),
					...(input.role !== undefined ? { role: input.role } : {}),
					...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
					...(passwordHash !== undefined ? { passwordHash } : {}),
					...(effectiveTotpSetup
						? {
								mfaSecret: effectiveTotpSetup.secret,
								lastTotpStep: null
							}
						: {})
				}
			});
		} catch (err) {
			if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
				throw new AppError('VALIDATION_ERROR', 'Email sudah terdaftar.', { field: 'email' });
			}
			throw err;
		}

		// #8: Cabut seluruh sesi aktif segera dalam transaksi yang sama bila password, mfaSecret, role, atau status aktif berubah
		let revokedSessionsCount = 0;
		if (shouldRevokeAllSessions) {
			const revokedRes = await tx.session.updateMany({
				where: { userId, revokedAt: null },
				data: { revokedAt: new Date() }
			});
			revokedSessionsCount = revokedRes.count;
			sessionsWereRevoked = true;
		}

		await writeAuditLog(tx, {
			actorId: adminActor.id,
			action: input.isActive === false ? 'USER_DEACTIVATED' : 'USER_UPDATED',
			entityType: 'User',
			entityId: user.id,
			before: {
				name: freshTarget.name,
				role: freshTarget.role,
				isActive: freshTarget.isActive,
				departmentId: freshTarget.departmentId,
				hasTotp: Boolean(freshTarget.mfaSecret)
			},
			after: {
				name: user.name,
				role: user.role,
				isActive: user.isActive,
				departmentId: user.departmentId,
				hasTotp: Boolean(user.mfaSecret),
				passwordChanged: Boolean(passwordHash),
				totpRegenerated: Boolean(effectiveTotpSetup),
				sessionsRevoked: shouldRevokeAllSessions,
				revokedSessionsCount
			},
			ip: ip ?? null
		});

		return user;
	}, DEFAULT_TX_OPTIONS);

	if (sessionsWereRevoked) {
		clearRefreshGraceForUser(userId);
	}

	const reauthRequired = sessionsWereRevoked && adminActor.id === userId;

	return {
		user: {
			id: updated.id,
			name: updated.name,
			email: updated.email,
			role: updated.role,
			isActive: updated.isActive,
			departmentId: updated.departmentId,
			hasTotp: Boolean(updated.mfaSecret),
			updatedAt: updated.updatedAt
		},
		...(totpSetup ? { totpSetup } : {}),
		...(reauthRequired ? { reauthRequired: true } : {})
	};
}

export async function listUserSessions(actor: PolicyUser | null | undefined, userId: string) {
	assertCan(actor, 'master:manage');

	const sessions = await prisma.session.findMany({
		where: { userId },
		orderBy: { createdAt: 'desc' },
		take: 25,
		select: {
			id: true,
			userId: true,
			deviceInfo: true,
			createdAt: true,
			expiresAt: true,
			revokedAt: true
		}
	});

	return { items: sessions };
}
