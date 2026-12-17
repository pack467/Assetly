import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '$lib/server/db';
import { type DbTx, DEFAULT_TX_OPTIONS, writeAuditLog } from '$lib/server/audit';
import { assertCan, type PolicyAction, type PolicyUser } from '$lib/server/policy';
import { AppError } from '$lib/shared/errors';
import { computeOperation2CHash, lockAndCheckOperation2C, recordOperation2C } from './operation2c';

export type Actor = PolicyUser | null | undefined;
export function parse<T extends z.ZodTypeAny>(schema: T, input: unknown): z.output<T> {
	const result = schema.safeParse(input);
	if (!result.success)
		throw new AppError(
			'VALIDATION_ERROR',
			'Periksa kolom dan format data. Jangan sertakan kredensial atau rahasia.'
		);
	return result.data;
}
export function missing(): never {
	throw new AppError('NOT_FOUND', 'Data tidak ditemukan.');
}
export function conflict(message: string): never {
	throw new AppError('INVALID_STATUS_TRANSITION', message, undefined, 409);
}
const actions = {
	'account:grant': 'ACCOUNT_GRANTED',
	'account:revoke': 'ACCOUNT_REVOKED',
	'clearance:open': 'CLEARANCE_OPENED',
	'clearance:cancel': 'CLEARANCE_CANCELLED',
	'clearance:finalize': 'CLEARANCE_FINALIZED'
} satisfies Partial<Record<PolicyAction, string>>;

export async function execute(
	actor: PolicyUser,
	permission: keyof typeof actions,
	employeeId: string,
	routeKey: string,
	payload: { clientOpId: string },
	ip: string | undefined,
	write: (tx: DbTx) => Promise<string>
) {
	const action = actions[permission];
	const params = {
		actorId: actor.id,
		action,
		clientOpId: payload.clientOpId,
		requestHash: computeOperation2CHash({ action, routeKey, payload })
	};
	const resource = { employeeId };
	assertCan(actor, permission, resource);
	const resultType = permission.startsWith('account:') ? 'EmployeeAccountAccess' : 'ItClearance';
	try {
		return await prisma.$transaction(
			async (tx) => {
				const { replay } = await lockAndCheckOperation2C(tx, {
					...params,
					opAction: action,
					allL2UserIds: [employeeId],
					guardLastAdmin: permission === 'clearance:finalize',
					requiredPolicyActions: [{ action: permission, resource }]
				});
				if (replay) return { id: replay.resultId, idempotentReplay: true };
				const id = await write(tx);
				await writeAuditLog(tx, {
					actorId: actor.id,
					action,
					entityType: resultType,
					entityId: id,
					ip
				});
				await recordOperation2C(tx, { ...params, resultType, resultId: id });
				return { id, idempotentReplay: false };
			},
			{ ...DEFAULT_TX_OPTIONS, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted }
		);
	} catch (e) {
		if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')
			conflict('Akses atau kasus aktif sudah terdaftar.');
		throw e;
	}
}
