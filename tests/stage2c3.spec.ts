import { getAssetScanInfo } from '../src/lib/server/services/assetService';
import { mapAssetScanResponseDto } from '../src/lib/server/dto';
import { GET as assets } from '../src/routes/api/v1/assets/+server';
import { it, beforeAll, afterAll, expect, vi } from 'vitest';
import { PrismaClient, type Role, type EvidencePurpose } from '@prisma/client';
import { randomUUID as uuid } from 'node:crypto';
import { execSync } from 'node:child_process';
import { prisma } from '../src/lib/server/db';
import { can, type PolicyUser } from '../src/lib/server/policy';
import { logger } from '../src/lib/server/logger';
import {
	grantAccountAccess,
	revokeAccountAccess,
	listAccountAccesses
} from '../src/lib/server/services/accountAccessService';
import {
	getClearance,
	openClearance,
	cancelClearance,
	finalizeClearance
} from '../src/lib/server/services/clearanceService';
import { createContract, assignSeat, releaseSeat } from '../src/lib/server/services/licenseService';
import { updateUser } from '../src/lib/server/services/userService';
import { updateEmployeeProfile } from '../src/lib/server/services/employeeService';
import {
	createLoan,
	approveLoan,
	returnLoanItem,
	rejectLoan
} from '../src/lib/server/services/loanService';
import { processSyncBatch } from '../src/lib/server/services/syncService';
import { createHandover, confirmHandover } from '../src/lib/server/services/handoverService';
import {
	issueAssetAssignment,
	returnAssetAssignment,
	handoffCustodyServiceOut
} from '../src/lib/server/services/custodyService';
import {
	createMaintenanceTicket,
	startMaintenanceTicket,
	completeMaintenanceTicket
} from '../src/lib/server/services/maintenanceService';
import { mapAssetRecordDto, mapSyncBatchResponseDto } from '../src/lib/server/dto';
import { stripErrorDetailsFields } from '../src/lib/server/vaultRedaction';
import { buildReportDataset } from '../src/lib/server/services/reportService';
import { GET as me } from '../src/routes/api/v1/auth/me/+server';
import { GET as users } from '../src/routes/api/v1/users/+server';
import { PATCH as userPatch } from '../src/routes/api/v1/users/[id]/+server';
import { PATCH as empPatch } from '../src/routes/api/v1/employees/[id]/+server';
import { POST as emergency } from '../src/routes/api/v1/users/[id]/revoke-sessions/+server';
import * as access from '../src/routes/api/v1/employees/[id]/account-accesses/+server';
import { POST as revoke } from '../src/routes/api/v1/account-accesses/[id]/revoke/+server';
import * as cases from '../src/routes/api/v1/clearances/+server';
import { GET as detail } from '../src/routes/api/v1/clearances/[id]/+server';
import { GET as check } from '../src/routes/api/v1/clearances/[id]/checklist/+server';
import { GET as pdf } from '../src/routes/api/v1/clearances/[id]/pdf/+server';
import { POST as cancel } from '../src/routes/api/v1/clearances/[id]/cancel/+server';
import { POST as finalize } from '../src/routes/api/v1/clearances/[id]/finalize/+server';

const isolated = vi.hoisted(() => {
	const url = new URL(process.env.DATABASE_URL!);
	const schema = 'clr_2c3_' + crypto.randomUUID().replaceAll('-', '');
	url.searchParams.set('schema', schema);
	return { schema, url: url.toString() };
});
vi.mock('../src/lib/server/db', async () => {
	const { PrismaClient: Client } = await import('@prisma/client');
	return { prisma: new Client({ datasourceUrl: isolated.url, log: [] }) };
});
const other = new PrismaClient({ datasourceUrl: isolated.url, log: [] });
const from = uuid(),
	to = uuid(),
	locationId = uuid();
let number = 0;
async function person(role: Role = 'BORROWER', legacy = false) {
	const id = uuid();
	await prisma.user.create({
		data: {
			id,
			role,
			name: 'Pegawai ' + ++number,
			email: id + '@test.invalid',
			passwordHash: 'dummy',
			employeeCode: legacy ? null : '00' + number,
			jobTitle: 'Staff',
			departmentId: from
		}
	});
	return { id, role, isActive: true };
}
let admin: PolicyUser, second: PolicyUser, sid: string, contractId: string;
const op = () => ({ clientOpId: uuid() });
const session = async (userId: string) =>
	(
		await prisma.session.create({
			data: { userId, refreshTokenHash: uuid(), expiresAt: new Date(Date.now() + 86400000) }
		})
	).id;
function event(user: PolicyUser, id = '', body: unknown = {}, sessionId = sid) {
	const url = new URL('https://itam.invalid/api/v1/test');
	return {
		url,
		params: { id },
		locals: { user, sessionId },
		getClientAddress: () => '127.0.0.1',
		request: new Request(url, { method: 'POST', body: JSON.stringify(body) })
	} as never;
}
beforeAll(async () => {
	execSync(
		process.platform === 'win32' ? 'npx.cmd prisma migrate deploy' : 'npx prisma migrate deploy',
		{ env: { ...process.env, DATABASE_URL: isolated.url }, stdio: 'pipe' }
	);
	expect(await other.$queryRawUnsafe('SELECT current_schema() AS name')).toEqual([
		{ name: isolated.schema }
	]);
	await prisma.department.createMany({
		data: [
			{ id: from, name: 'Asal', code: 'AS' },
			{ id: to, name: 'Tujuan', code: 'TU' }
		]
	});
	await prisma.location.create({ data: { id: locationId, name: 'Kantor' } });
	admin = await person('ADMIN');
	second = await person('ADMIN');
	sid = await session(admin.id);
	contractId = (
		await createContract(admin, {
			...op(),
			kind: 'SOFTWARE',
			seatLimit: 50,
			code: 'TEST-LIC',
			name: 'Contract Canary'
		})
	).id;
}, 90000);
afterAll(async () => {
	await other.$disconnect();
	if (/^clr_2c3_[a-f0-9]{32}$/.test(isolated.schema))
		await prisma.$executeRawUnsafe('DROP SCHEMA IF EXISTS "' + isolated.schema + '" CASCADE');
	await prisma.$disconnect();
});
const now = () => new Date();
const photo = async (userId: string, purpose: EvidencePurpose) =>
	(
		await prisma.evidence.create({
			data: {
				userId,
				purpose,
				locationId,
				imageKey: uuid(),
				takenAtDevice: now(),
				uploadedAtDevice: now(),
				receivedAtServer: now(),
				gpsAvailable: false,
				contentSha256: 'a'.repeat(64)
			}
		})
	).id;
const asset = async (approval = false) =>
	prisma.asset.create({
		data: {
			code: 'PC-' + ++number,
			name: 'PC',
			serialNumber: 'SN' + number,
			qrToken: uuid(),
			category: { create: { name: 'Category ' + number, requiresApproval: approval } }
		}
	});
const loanInput = async (actor: PolicyUser, approval = false) => ({
	assetId: (await asset(approval)).id,
	evidenceId: await photo(actor.id, 'CHECKOUT'),
	purpose: 'Training',
	expectedReturnAt: new Date(Date.now() + 86400000).toISOString()
});
const loan = async (actor: PolicyUser, approval = false) =>
	(await createLoan(actor, await loanInput(actor, approval))).loan;
const issue = async (employeeId: string) => ({
	...op(),
	employeeId,
	assetId: (await asset()).id,
	assetVersion: 0,
	evidenceId: await photo(admin.id, 'CUSTODY_ISSUE')
});
const seat = (userId: string) => assignSeat(second, contractId, { ...op(), userId });
const account = () => ({
	...op(),
	kind: 'ERP',
	systemName: 'Finance',
	accountIdentifier: 'ACCT-CANARY',
	accessScope: 'Baca'
});
const grant = (id: string) => grantAccountAccess(second, id, account());
const drop = (id: string) =>
	revokeAccountAccess(second, id, { ...op(), revocationRef: 'REF-CANARY' });
const start = async (employeeId: string, transfer = false) =>
	(
		await openClearance(admin, {
			...op(),
			employeeId,
			reason: transfer ? 'TRANSFER' : 'RESIGN',
			toDepartmentId: transfer ? to : null
		})
	).id;
const finish = (id: string) => finalizeClearance(admin, id, op());
const stop = (id: string) =>
	cancelClearance(second, id, { ...op(), cancelReason: 'Dibatalkan oleh HRD' });
const wins = (results: PromiseSettledResult<unknown>[]) =>
	results.filter((r) => r.status === 'fulfilled').length;
const counts = async (id: string) => (await getClearance(admin, id)).checklist!.counts;
it('enforces role and self-approval policy on every handler', async () => {
	for (const actor of [await person('OFFICER'), await person()]) {
		for (const handler of [
			access.GET,
			access.POST,
			revoke,
			cases.GET,
			cases.POST,
			detail,
			check,
			pdf,
			cancel,
			finalize,
			emergency
		])
			expect((await handler(event(actor, uuid()))).status).toBe(403);
	}
	expect(can(admin, 'clearance:finalize')).toBe(false);
	for (const action of [
		'consumable:manage',
		'ipam:manage',
		'gate_pass:issue',
		'asset_secret:reveal'
	] as const) {
		expect(can(admin, action)).toBe(true);
		expect(can(second, 'clearance:finalize', { employeeId: admin.id })).toBe(true);
	}
	expect(can({ ...admin, isActive: undefined }, 'account:read')).toBe(false);
	const id = await start(admin.id);
	expect((await finalize(event(admin, id, op()))).status).toBe(403);
	await stop(id);
});
it('rejects credentials and never echoes raw data into logs, errors or ordinary DTOs', async () => {
	const emp = await person();
	const spy = vi.spyOn(logger, 'error');
	try {
		for (const field of [
			'password',
			'otp',
			'pin',
			'totp',
			'secret',
			'privateKey',
			'recoveryCode',
			'fingerprintTemplate',
			'token',
			'accountIdentifier',
			'accessScope',
			'systemName'
		]) {
			const res = await access.POST(
				event(admin, emp.id, { ...account(), [field]: 'password=CANARY-HIDDEN' })
			);
			expect(res.status).toBe(400);
			expect(await res.text()).not.toContain('CANARY-HIDDEN');
		}
		const row = await grant(emp.id);
		await expect(
			revokeAccountAccess(admin, row.id, { ...op(), revocationRef: '-----BEGIN PRIVATE KEY-----' })
		).rejects.toMatchObject({ status: 400 });
		await drop(row.id);
		const marker = {
			accountIdentifier: 'ACCT-CANARY',
			clearances: ['ACCT-CANARY'],
			revocationRef: 'REF-CANARY',
			accountAccesses: [{ name: 'ACCT-CANARY' }]
		};
		const exposed = [
			spy.mock.calls,
			await prisma.auditLog.findMany(),
			await (await me(event({ ...emp, ...marker }))).json(),
			await (await users(event(admin))).json(),
			mapAssetRecordDto(emp, { name: 'PC', ...marker }),
			stripErrorDetailsFields([marker]),
			mapSyncBatchResponseDto(emp, { results: [{ data: marker }] } as never),
			await buildReportDataset(admin, 'assets', { format: 'json', page: 1, pageSize: 10 })
		];
		expect(JSON.stringify(exposed)).not.toContain('CANARY');
	} finally {
		spy.mockRestore();
	}
});
it('normalizes duplicate active rights and MACs, preserves grant history, supports cancellation and replay', async () => {
	const emp = await person('BORROWER', true);
	const input = account();
	const first = await grantAccountAccess(admin, emp.id, input);
	expect(await grantAccountAccess(admin, emp.id, input)).toMatchObject({
		id: first.id,
		idempotentReplay: true
	});
	await expect(
		grantAccountAccess(second, emp.id, {
			...account(),
			systemName: ' finance ',
			accessScope: 'BACA'
		})
	).rejects.toMatchObject({ status: 409 });
	await grantAccountAccess(admin, emp.id, { ...account(), accessScope: 'Edit' });
	const wifi = await grantAccountAccess(admin, emp.id, {
		...account(),
		kind: 'WIFI_MAC',
		accountIdentifier: 'aa-bb-cc-dd-ee-ff'
	});
	expect(
		(await listAccountAccesses(admin, emp.id)).items.find((e) => e.id === wifi.id)
			?.accountIdentifier
	).toBe('AA:BB:CC:DD:EE:FF');
	await expect(updateUser(admin, emp.id, { isActive: false })).rejects.toMatchObject({
		code: 'USER_HOLDS_ASSETS'
	});
	const id = await start(emp.id);
	await expect(start(emp.id)).rejects.toMatchObject({ status: 409 });
	await expect(grant(emp.id)).rejects.toMatchObject({ status: 409 });
	await expect(seat(emp.id)).rejects.toMatchObject({ status: 409 });
	expect((await finalize(event(admin, id, { ...op(), counts: { accounts: 0 } }))).status).toBe(400);
	await drop(first.id);
	await expect(drop(first.id)).rejects.toMatchObject({ status: 409 });
	await expect(
		other.employeeAccountAccess.update({
			where: { id: first.id },
			data: { revokedAt: null, revokedById: null, revocationRef: null }
		})
	).rejects.toThrow();
	expect((await counts(id)).accounts).toBe(2);
	await stop(id);
	await grant(emp.id);
	await expect(
		other.itClearance.update({ where: { id }, data: { cancelReason: 'changed' } })
	).rejects.toThrow();
});

it('blocks profile bypass, stale sync, approvals and on-behalf loans, permits rejection', async () => {
	const u = await person();
	expect((await userPatch(event(admin, u.id, { isActive: false }))).status).toBe(409);
	expect((await userPatch(event(admin, u.id, { departmentId: to }))).status).toBe(409);
	for (const body of [{ employeeCode: null }, { departmentId: to }])
		expect((await empPatch(event(admin, u.id, body))).status).toBe(409);
	const pending = await loan(u, true);
	const offline = await loanInput(u);
	const id = await start(u.id);
	expect((await empPatch(event(admin, u.id, { jobTitle: 'Lead' }))).status).toBe(409);
	expect((await userPatch(event(admin, u.id, { name: 'Other user' }))).status).toBe(409);
	await expect(approveLoan(admin, pending.id)).rejects.toMatchObject({ status: 409 });
	await expect(
		createLoan(admin, { ...(await loanInput(admin)), borrowerId: u.id })
	).rejects.toMatchObject({ status: 409 });
	const sync = {
		operations: [
			{
				...op(),
				type: 'LOAN_CREATE' as const,
				clientCreatedAt: now().toISOString(),
				payload: offline
			}
		]
	};
	for (let i = 0; i < 2; i++)
		expect((await processSyncBatch(u, sync)).results[0].status).toBe('CONFLICT');
	expect((await counts(id)).loans).toBe(1);
	await rejectLoan(admin, pending.id, 'Proses pengunduran diri');
	expect((await counts(id)).loans).toBe(0);
	await session(u.id);
	expect((await emergency(event(admin, u.id))).status).toBe(200);
	expect(await other.session.count({ where: { userId: u.id, revokedAt: null } })).toBe(0);
	await stop(id);
});
it('serializes OPEN against fresh grant, seat, checkout, custody and inbound handover confirmation', async () => {
	for (const kind of ['accounts', 'seats', 'loans', 'custody', 'incoming']) {
		const emp = await person();
		const checkout = await loanInput(emp),
			payload = await issue(emp.id);
		const giver = await person();
		const ho =
			kind === 'incoming'
				? (
						await createHandover(giver, {
							loanId: (await loan(giver)).id,
							receiverId: emp.id,
							autoConfirmGiver: true
						})
					).handover
				: null;
		const write = () =>
			kind === 'incoming'
				? confirmHandover(emp, ho!.id, {})
				: kind === 'loans'
					? createLoan(emp, checkout)
					: kind === 'seats'
						? seat(emp.id)
						: kind === 'accounts'
							? grant(emp.id)
							: issueAssetAssignment(second, payload);
		const [opened, added] = await Promise.allSettled([start(emp.id), write()]);
		if (opened.status === 'rejected') throw opened.reason;
		const n = await counts(opened.value);
		const value =
			kind === 'incoming' || kind === 'loans'
				? n.loans
				: kind === 'accounts'
					? n.accounts
					: kind === 'seats'
						? n.seats
						: n.custody;
		if (added.status === 'rejected') expect(added.reason).toMatchObject({ status: 409 });
		expect(value).toBe(added.status === 'fulfilled' ? 1 : 0);
		if (value) await expect(finish(opened.value)).rejects.toMatchObject({ status: 409 });
		else await finish(opened.value);
	}
});
it('permits outgoing handover, supersedes only pending inbound requests even after transfer', async () => {
	const u = await person(),
		giver = await person(),
		peer = await person();
	const source = await loan(giver),
		held = await loan(u);
	const pending = await createHandover(giver, {
		loanId: source.id,
		receiverId: u.id,
		autoConfirmGiver: true
	});
	const sibling = await createHandover(giver, {
		loanId: source.id,
		receiverId: peer.id,
		autoConfirmGiver: true
	});
	const id = await start(u.id, true);
	await expect(
		createHandover(giver, { loanId: source.id, receiverId: u.id, autoConfirmGiver: true })
	).rejects.toMatchObject({ status: 409 });
	await expect(confirmHandover(u, pending.handover.id, {})).rejects.toMatchObject({ status: 409 });
	const outgoing = await createHandover(u, {
		loanId: held.id,
		receiverId: peer.id,
		autoConfirmGiver: true
	});
	await confirmHandover(peer, outgoing.handover.id, {});
	expect((await counts(id)).loans).toBe(0);
	await finish(id);
	expect(
		(await other.handover.findUniqueOrThrow({ where: { id: pending.handover.id } })).documentNo
	).toBe('SUPERSEDED-' + pending.handover.id);
	expect(
		(await other.handover.findUniqueOrThrow({ where: { id: sibling.handover.id } })).documentNo
	).toBeNull();
	await expect(confirmHandover(u, pending.handover.id, {})).rejects.toMatchObject({ status: 409 });
});
it('counts all four groups, blocks service-out and keeps device seats on returned machines', async () => {
	const u = await person();
	const payload = await issue(u.id);
	const assignmentId = String((await issueAssetAssignment(admin, payload)).assignment.id);
	const device = await assignSeat(admin, contractId, { ...op(), assetId: payload.assetId });
	const { ticket } = await createMaintenanceTicket(admin, {
		assetId: payload.assetId,
		kind: 'REPAIR',
		priority: 2,
		problem: 'Kipas rusak'
	});
	await startMaintenanceTicket(admin, ticket.id, {
		...op(),
		handler: 'INTERNAL',
		assignmentId,
		serviceInEvidenceId: await photo(admin.id, 'CUSTODY_SERVICE_IN')
	});
	const accountRow = await grant(u.id),
		personal = await seat(u.id),
		temporary = await loan(u);
	const id = await start(u.id);
	const summary = await (await check(event(admin, id))).json();
	expect(summary.checklist.counts).toEqual({ loans: 1, custody: 1, seats: 1, accounts: 1 });
	expect(summary.checklist.custody[0].state).toBe('IN_SERVICE');
	expect(summary.checklist.deviceSeats).toHaveLength(1);
	await expect(finish(id)).rejects.toMatchObject({ status: 409 });
	await completeMaintenanceTicket(admin, ticket.id, {
		...op(),
		outcome: 'REPAIRED',
		cost: 0,
		result: 'Uji kipas berhasil'
	});
	await expect(
		handoffCustodyServiceOut(admin, assignmentId, {
			...op(),
			ticketId: ticket.id,
			evidenceId: await photo(admin.id, 'CUSTODY_SERVICE_OUT')
		})
	).rejects.toMatchObject({ status: 409 });
	const item = await prisma.loanItem.findFirstOrThrow({ where: { loanId: temporary.id } });
	const evidenceId = await photo(u.id, 'RETURN');
	const [race, ...reductions] = await Promise.allSettled([
		finish(id),
		returnLoanItem(u, item.id, { returnCondition: 'NORMAL', evidenceId }),
		drop(accountRow.id),
		releaseSeat(second, personal.id, { ...op(), releaseReason: 'Keluar' })
	]);
	expect(race.status).toBe('rejected');
	for (const result of reductions) if (result.status === 'rejected') throw result.reason;
	await returnAssetAssignment(admin, assignmentId, {
		...op(),
		evidenceId: await photo(admin.id, 'CUSTODY_RETURN'),
		condition: 'NORMAL',
		accessories: []
	});
	await finish(id);
	expect(
		(await other.licenseSeatAssignment.findUniqueOrThrow({ where: { id: device.id } })).releasedAt
	).toBeNull();
	const info = await getClearance(admin, id);
	expect(info.snapshot?.references).toHaveLength(2);
	expect(JSON.stringify(info.snapshot)).not.toMatch(
		/ACCT-CANARY|Contract Canary|REF-CANARY|evidence|127\.0\.0/
	);
});
it('TRANSFER freezes one A4 CLR, preserves sessions and permits new rights', async () => {
	const emp = await person();
	const sessionId = await session(emp.id);
	const id = await start(emp.id, true);
	await other.department.update({ where: { id: to }, data: { isActive: false } });
	try {
		await expect(finish(id)).rejects.toMatchObject({ status: 409 });
	} finally {
		await other.department.update({ where: { id: to }, data: { isActive: true } });
	}
	const input = op();
	const result = await finalizeClearance(admin, id, input);
	expect(result.document.documentNo).toMatch(/^CLR-\d{4}-\d{6}$/);
	expect((await finalizeClearance(admin, id, input)).idempotentReplay).toBe(true);
	expect(await other.user.findUnique({ where: { id: emp.id } })).toMatchObject({
		isActive: true,
		departmentId: to
	});
	expect(
		(await other.session.findUniqueOrThrow({ where: { id: sessionId } })).revokedAt
	).toBeNull();
	await grant(emp.id);
	await seat(emp.id);
	const download = async () => {
		const res = await pdf(event(admin, id));
		expect(res.status).toBe(200);
		expect(res.headers.get('cache-control')).toBe('private, no-store');
		return Buffer.from(await res.arrayBuffer()).toString('latin1');
	};
	const before = await download();
	expect(before.startsWith('%PDF')).toBe(true);
	expect(before.match(/\/Type \/Page\b/g)).toHaveLength(1);
	await updateEmployeeProfile(admin, emp.id, { jobTitle: 'Direktur' });
	expect((await getClearance(admin, id)).snapshot?.employee.jobTitle).toBe('Staff');
	expect(await download()).toBe(before);
	expect((await pdf(event(admin, id, {}, uuid()))).status).toBe(401);
	expect(
		await prisma.auditLog.count({
			where: { entityId: result.document.id, action: 'CLEARANCE_DOCUMENT_DOWNLOADED' }
		})
	).toBe(2);
	await expect(
		other.clearanceDocument.update({ where: { clearanceId: id }, data: { snapshot: {} } })
	).rejects.toThrow();
	await expect(other.clearanceDocument.delete({ where: { clearanceId: id } })).rejects.toThrow();
	await expect(other.itClearance.update({ where: { id }, data: { version: 9 } })).rejects.toThrow();
});
it('enforces deferred document pairing, self guard, shift and last admin protection', async () => {
	const u = await person('OFFICER');
	const id = await start(u.id);
	await expect(
		other.clearanceDocument.create({
			data: {
				clearanceId: id,
				issuedById: admin.id,
				documentNo: 'CLR-2026-999999',
				snapshot: {},
				templateVersion: 1
			}
		})
	).rejects.toThrow();
	await expect(
		other.itClearance.update({
			where: { id },
			data: { state: 'FINALIZED', closedById: admin.id, closedAt: now() }
		})
	).rejects.toThrow();
	await prisma.shift.create({ data: { userId: u.id } });
	await expect(finish(id)).rejects.toMatchObject({ status: 409, details: { openShiftsCount: 1 } });
	await other.user.update({ where: { id: second.id }, data: { isActive: false } });
	try {
		await expect(updateUser(admin, admin.id, { isActive: false })).rejects.toThrow();
		const { validateUserChange } = await import('../src/lib/server/services/clearanceGuard');
		await expect(
			validateUserChange(
				prisma,
				{ id: admin.id, role: 'ADMIN', isActive: true },
				{ isActive: false }
			)
		).rejects.toMatchObject({ status: 409 });
	} finally {
		await other.user.update({ where: { id: second.id }, data: { isActive: true } });
	}
});
it('rolls back failed audit, then exactly one parallel RESIGN revokes every session', async () => {
	const u = await person();
	await session(u.id);
	await session(u.id);
	const id = await start(u.id);
	await other.$executeRawUnsafe(
		`ALTER TABLE "AuditLog" ADD CONSTRAINT fail_clr CHECK (action <> 'CLEARANCE_FINALIZED') NOT VALID`
	);
	try {
		await expect(finish(id)).rejects.toThrow();
		expect((await other.user.findUniqueOrThrow({ where: { id: u.id } })).isActive).toBe(true);
		expect(await other.session.count({ where: { userId: u.id, revokedAt: null } })).toBe(2);
		expect((await other.itClearance.findUniqueOrThrow({ where: { id } })).state).toBe('OPEN');
		expect(await other.clearanceDocument.count({ where: { clearanceId: id } })).toBe(0);
	} finally {
		await other.$executeRawUnsafe('ALTER TABLE "AuditLog" DROP CONSTRAINT fail_clr');
	}
	expect(wins(await Promise.allSettled([finish(id), finalizeClearance(second, id, op())]))).toBe(1);
	expect(await other.clearanceDocument.count({ where: { clearanceId: id } })).toBe(1);
	expect((await other.user.findUniqueOrThrow({ where: { id: u.id } })).isActive).toBe(false);
	expect(await other.session.count({ where: { userId: u.id, revokedAt: null } })).toBe(0);
	const another = await start((await person()).id);
	expect(wins(await Promise.allSettled([stop(another), finish(another)]))).toBe(1);
	const final = await other.itClearance.findUniqueOrThrow({ where: { id: another } });
	expect(await other.clearanceDocument.count({ where: { clearanceId: another } })).toBe(
		final.state === 'FINALIZED' ? 1 : 0
	);
});

it('guards initial department setup and keeps identifiers private across API projections', async () => {
	const emp = await person();
	await other.user.update({ where: { id: emp.id }, data: { departmentId: null } });
	expect((await empPatch(event(admin, emp.id, { departmentId: from }))).status).toBe(200);
	expect((await userPatch(event(admin, emp.id, { employeeCode: null }))).status).toBe(400);
	const entry = await access.POST(event(admin, emp.id, account()));
	expect(entry.status).toBe(201);
	const row = await entry.json();
	const { id } = await (
		await cases.POST(event(admin, '', { ...op(), employeeId: emp.id, reason: 'RESIGN' }))
	).json();
	expect((await cases.GET(event(admin))).status).toBe(200);
	expect((await (await detail(event(admin, id))).json()).checklist.counts.accounts).toBe(1);
	const sample = await asset();
	for (const actor of [admin, emp]) {
		const dto = mapAssetScanResponseDto(
			actor,
			await getAssetScanInfo(actor, { qrToken: sample.qrToken })
		);
		expect(JSON.stringify([dto, await (await assets(event(actor))).json()])).not.toContain(
			'ACCT-CANARY'
		);
	}
	const ref = { ...op(), revocationRef: 'IT-100' };
	expect((await revoke(event(admin, row.id, ref))).status).toBe(200);
	expect((await (await revoke(event(admin, row.id, ref))).json()).idempotentReplay).toBe(true);
	expect((await cancel(event(admin, id, { ...op(), cancelReason: 'Uji selesai' }))).status).toBe(
		200
	);
});
it('prevents orphaned account records after audit failure and forbids destructive SQL', async () => {
	const employee = await person();
	await other.$executeRawUnsafe(
		`ALTER TABLE "AuditLog" ADD CONSTRAINT fail_account CHECK (action <> 'ACCOUNT_GRANTED') NOT VALID`
	);
	try {
		await expect(grant(employee.id)).rejects.toThrow();
		expect(await other.employeeAccountAccess.count({ where: { employeeId: employee.id } })).toBe(0);
	} finally {
		await other.$executeRawUnsafe('ALTER TABLE "AuditLog" DROP CONSTRAINT fail_account');
	}
	const right = await grant(employee.id);
	await expect(
		other.employeeAccountAccess.update({ where: { id: right.id }, data: { systemName: 'Changed' } })
	).rejects.toThrow();
	await expect(other.employeeAccountAccess.delete({ where: { id: right.id } })).rejects.toThrow();
	for (const sql of [
		'TRUNCATE "EmployeeAccountAccess"',
		'TRUNCATE "ItClearance","ClearanceDocument"',
		'DELETE FROM "ItClearance"'
	])
		await expect(other.$executeRawUnsafe(sql)).rejects.toThrow();
});
