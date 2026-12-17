import { createHash } from 'node:crypto';
import type { Operation2C } from '@prisma/client';
import type { DbTx } from '$lib/server/audit';
import { lockGlobalGuard, lockSyncOp, lockUsers } from '$lib/server/locks';
import {
	assertCan,
	type PolicyAction,
	type PolicyResource,
	type PolicyUser
} from '$lib/server/policy';
import { AppError } from '$lib/shared/errors';

function canonicalizeForHash(value: unknown): unknown {
	if (value === null || value === undefined || typeof value !== 'object') {
		return value ?? null;
	}
	if (value instanceof Date) {
		return value.toISOString();
	}
	if (Array.isArray(value)) {
		return value.map(canonicalizeForHash);
	}
	const record = value as Record<string, unknown>;
	const sortedKeys = Object.keys(record).sort();
	const out: Record<string, unknown> = {};
	for (const key of sortedKeys) {
		if (record[key] !== undefined) {
			out[key] = canonicalizeForHash(record[key]);
		}
	}
	return out;
}

export function computeOperation2CHash(params: {
	action: string;
	routeKey: string;
	payload: unknown;
}): string {
	const canonical = canonicalizeForHash({
		action: params.action,
		routeKey: params.routeKey,
		payload: params.payload
	});
	return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * Mengakuisisi L0 (`lockSyncOp(clientOpId)`) diikuti L2 (`lockUsers(userIds)`),
 * memverifikasi ulang bahwa aktor masih aktif dan memiliki izin `requiredActions`,
 * lalu memeriksa apakah `clientOpId` adalah replay sah pada `Operation2C`.
 */
export async function lockAndCheckOperation2C(
	tx: DbTx,
	params: {
		clientOpId: string;
		actorId: string;
		allL2UserIds: Iterable<string>;
		opAction: string;
		guardLastAdmin?: boolean;
		requestHash: string;
		requiredPolicyActions: Array<{ action: PolicyAction; resource?: PolicyResource }>;
	}
): Promise<{
	freshActor: PolicyUser;
	replay: Operation2C | null;
}> {
	const trimmedOpId = params.clientOpId.trim();
	await lockSyncOp(tx, trimmedOpId);
	if (params.guardLastAdmin) await lockGlobalGuard(tx, 'user_last_admin_guard');
	const existingOp = await tx.operation2C.findUnique({
		where: { clientOpId: trimmedOpId }
	});

	await lockUsers(tx, [params.actorId, ...params.allL2UserIds]);

	const freshActorRow = await tx.user.findUnique({
		where: { id: params.actorId },
		select: { id: true, role: true, isActive: true }
	});
	if (!freshActorRow || !freshActorRow.isActive) {
		throw new AppError('UNAUTHENTICATED', 'Akun pengguna sudah tidak aktif.');
	}
	for (const req of params.requiredPolicyActions) {
		assertCan(freshActorRow, req.action, req.resource);
	}

	if (existingOp) {
		if (
			existingOp.actorId !== params.actorId ||
			existingOp.action !== params.opAction ||
			existingOp.requestHash !== params.requestHash
		) {
			throw new AppError(
				'DUPLICATE_OPERATION',
				'clientOpId sudah digunakan oleh pengguna atau isi permintaan yang berbeda.',
				{ clientOpId: trimmedOpId },
				409
			);
		}
		return {
			freshActor: freshActorRow,
			replay: existingOp
		};
	}

	return {
		freshActor: freshActorRow,
		replay: null
	};
}

export async function recordOperation2C(
	tx: DbTx,
	params: {
		clientOpId: string;
		actorId: string;
		action: string;
		requestHash: string;
		resultType: string;
		resultId: string;
	}
): Promise<Operation2C> {
	return tx.operation2C.create({
		data: {
			clientOpId: params.clientOpId.trim(),
			actorId: params.actorId,
			action: params.action,
			requestHash: params.requestHash,
			resultType: params.resultType,
			resultId: params.resultId
		}
	});
}
