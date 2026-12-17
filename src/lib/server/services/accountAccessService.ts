import { prisma } from '$lib/server/db';
import { assertCan } from '$lib/server/policy';
import { lockAccountKeys } from '$lib/server/locks';
import { assertNoOpenClearance } from './clearanceGuard';
import { type Actor, conflict, execute, missing, parse } from './clearanceCommands';
import { grantSchema, revokeSchema } from '$lib/shared/schemas/clearance';

export function accountKey(row: { systemName: string; accountIdentifier: string }) {
	return JSON.stringify([
		row.systemName.trim().toLowerCase(),
		row.accountIdentifier.trim().toLowerCase()
	]);
}
const who = { select: { id: true, name: true } };
export async function listAccountAccesses(actor: Actor, employeeId: string) {
	assertCan(actor, 'account:read');
	if (!(await prisma.user.count({ where: { id: employeeId } }))) missing();
	const items = await prisma.employeeAccountAccess.findMany({
		where: { employeeId },
		orderBy: [{ grantedAt: 'desc' }, { id: 'asc' }],
		select: {
			id: true,
			kind: true,
			systemName: true,
			accountIdentifier: true,
			accessScope: true,
			grantedBy: who,
			grantedAt: true,
			revokedAt: true,
			revokedBy: who,
			revocationRef: true
		}
	});
	return {
		items: items.map((item) => ({ ...item, status: item.revokedAt ? 'REVOKED' : 'ACTIVE' }))
	};
}
export async function grantAccountAccess(
	actor: Actor,
	employeeId: string,
	body: unknown,
	ip?: string
) {
	assertCan(actor, 'account:grant');
	const input = parse(grantSchema, body);
	return execute(actor, 'account:grant', employeeId, employeeId, input, ip, async (tx) => {
		await assertNoOpenClearance(tx, employeeId);
		if (!(await tx.user.count({ where: { id: employeeId, isActive: true } })))
			conflict('Karyawan tidak aktif.');
		await lockAccountKeys(tx, [accountKey(input)]);
		const { kind, systemName, accountIdentifier, accessScope } = input;
		return (
			await tx.employeeAccountAccess.create({
				data: {
					employeeId,
					kind,
					systemName,
					accountIdentifier,
					accessScope,
					grantedAt: new Date(),
					grantedById: actor.id
				}
			})
		).id;
	});
}
export async function revokeAccountAccess(actor: Actor, id: string, body: unknown, ip?: string) {
	assertCan(actor, 'account:revoke');
	const input = parse(revokeSchema, body);
	const row = (await prisma.employeeAccountAccess.findUnique({ where: { id } })) ?? missing();
	return execute(actor, 'account:revoke', row.employeeId, id, input, ip, async (tx) => {
		await lockAccountKeys(tx, [accountKey(row)]);
		const { count } = await tx.employeeAccountAccess.updateMany({
			where: { id, revokedAt: null },
			data: { revokedAt: new Date(), revokedById: actor.id, revocationRef: input.revocationRef }
		});
		if (!count) conflict('Hak akses sudah dicabut.');
		return id;
	});
}
