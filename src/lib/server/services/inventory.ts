import { z } from 'zod';
import type { DbTx } from '$lib/server/audit';
import type { PolicyUser } from '$lib/server/policy';
import { trackAssetRowLockInTest } from '$lib/server/locks';
import { AppError } from '$lib/shared/errors';
export type Actor = PolicyUser | null | undefined;
export const label = z.string().trim().min(1).max(160);
export const ref = z.string().uuid().nullish();
export const flag = z
	.enum(['true', 'false'])
	.transform((s) => s === 'true')
	.optional();
export function missing(): never {
	throw new AppError('NOT_FOUND', 'Data tidak ditemukan.');
}
export function invalid(message: string): never {
	throw new AppError('VALIDATION_ERROR', message);
}
export function conflict(message: string): never {
	throw new AppError('DUPLICATE_OPERATION', message);
}
export function paged<T>(
	items: T[],
	total: number,
	{ page, pageSize }: { page: number; pageSize: number }
) {
	return {
		items,
		pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) }
	};
}
export async function lockActiveAsset(tx: DbTx, id: string) {
	trackAssetRowLockInTest(tx, id);
	const [asset] = await tx.$queryRaw<
		{ status: string }[]
	>`SELECT status::text FROM "Asset" WHERE id=${id} FOR UPDATE`;
	if (!asset || asset.status === 'RETIRED') invalid('Aset tidak ditemukan atau sudah diafkir.');
}
