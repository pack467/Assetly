import type { DbTx } from '$lib/server/audit';
import type { User } from '@prisma/client';
import { AppError } from '$lib/shared/errors';

// Caller owns L2 on employeeId. Never acquire a lower-level lock here.
export async function assertNoOpenClearance(tx: DbTx, employeeId: string) {
	if (await tx.itClearance.count({ where: { employeeId, state: 'OPEN' } }))
		throw new AppError(
			'INVALID_STATUS_TRANSITION',
			'Ada proses IT Clearance. Perubahan ini diblokir.',
			undefined,
			409
		);
}
export async function guardProfile(
	tx: DbTx,
	user: Pick<User, 'id' | 'employeeCode' | 'departmentId'>,
	input: { employeeCode?: string | null; departmentId?: string | null; isActive?: boolean }
) {
	await assertNoOpenClearance(tx, user.id);
	if (
		user.employeeCode &&
		(input.employeeCode === null ||
			input.isActive === false ||
			(user.departmentId &&
				input.departmentId !== undefined &&
				input.departmentId !== user.departmentId))
	)
		throw new AppError(
			'INVALID_STATUS_TRANSITION',
			'NIK tidak boleh dihapus. Gunakan IT Clearance untuk resign atau mutasi.',
			undefined,
			409
		);
}
export async function validateUserChange(
	tx: DbTx,
	user: Pick<User, 'id' | 'role' | 'isActive'>,
	input: { role?: User['role']; isActive?: boolean }
) {
	const userId = user.id;
	const disabling = input.isActive === false && user.isActive;
	if (disabling) {
		const [activeLoanItemsCount, activeCustodyCount, personalSeatCount, accountCount] =
			await Promise.all([
				tx.loanItem.count({ where: { returnedAt: null, loan: { borrowerId: userId } } }),
				tx.assetAssignment.count({ where: { employeeId: userId, endedAt: null } }),
				tx.licenseSeatAssignment.count({ where: { userId, releasedAt: null } }),
				tx.employeeAccountAccess.count({ where: { employeeId: userId, revokedAt: null } })
			]);
		if (activeLoanItemsCount + activeCustodyCount + personalSeatCount + accountCount)
			throw new AppError(
				'USER_HOLDS_ASSETS',
				'Masih ada tanggungan aset, lisensi atau akses aktif.',
				{ activeLoanItemsCount, activeCustodyCount, personalSeatCount, accountCount },
				409
			);
	}
	if (disabling || (input.role === 'BORROWER' && user.role !== 'BORROWER')) {
		const openShiftsCount = await tx.shift.count({ where: { userId, status: 'OPEN' } });
		if (openShiftsCount)
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				'Selesaikan shift terbuka terlebih dahulu.',
				{ openShiftsCount },
				409
			);
	}
	if (
		user.role === 'ADMIN' &&
		user.isActive &&
		(disabling || (input.role && input.role !== 'ADMIN'))
	) {
		if (!(await tx.user.count({ where: { id: { not: userId }, role: 'ADMIN', isActive: true } })))
			throw new AppError(
				'VALIDATION_ERROR',
				'Sistem wajib menyisakan minimal satu akun ADMIN yang aktif.',
				{ field: disabling ? 'isActive' : 'role' },
				409
			);
	}
}
