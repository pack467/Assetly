import { Prisma } from '@prisma/client';
import { env } from '$env/dynamic/private';
import { prisma } from '$lib/server/db';
import { type DbTx, DEFAULT_TX_OPTIONS, writeAuditLog } from '$lib/server/audit';
import { assertCan } from '$lib/server/policy';
import {
	lockUsers,
	lockLoan,
	lockMasters,
	lockCustodies,
	lockAccountKeys,
	lockContracts
} from '$lib/server/locks';
import { clearRefreshGraceForUser } from '$lib/server/auth/service';
import { clearanceSnapshot, renderClearancePdf } from '$lib/server/pdf/clearance';
import { AppError } from '$lib/shared/errors';
import {
	cancelSchema,
	finalizeSchema,
	openSchema,
	listSchema
} from '$lib/shared/schemas/clearance';
import { type Actor, conflict, execute, missing, parse } from './clearanceCommands';
import { validateUserChange, assertNoOpenClearance } from './clearanceGuard';
import { accountKey } from './accountAccessService';
import { generateSupersededMarker } from './handoverService';
import { revokeSessionsInTx } from './userService';
import { wibDay } from './cmdbService';

const identity = { id: true, name: true } as const;
const employeeFields = { ...identity, employeeCode: true, jobTitle: true } as const;
const caseSelect = {
	id: true,
	employeeId: true,
	state: true,
	reason: true,
	version: true,
	openedAt: true,
	closedAt: true,
	cancelReason: true,
	fromDepartment: { select: identity },
	toDepartment: { select: identity },
	employee: { select: employeeFields },
	document: { select: { documentNo: true, templateVersion: true, snapshot: true } }
} satisfies Prisma.ItClearanceSelect;
type CaseRow = Prisma.ItClearanceGetPayload<{ select: typeof caseSelect }>;
function frozen(doc: NonNullable<CaseRow['document']>) {
	const parsed = clearanceSnapshot.safeParse(doc.snapshot);
	if (doc.templateVersion !== 1 || !parsed.success || parsed.data.documentNo !== doc.documentNo)
		throw new AppError('INTERNAL_ERROR', 'Dokumen clearance tidak valid.');
	return parsed.data;
}
function summary({ document, ...row }: CaseRow) {
	if (row.state !== 'FINALIZED') return row;
	const s = frozen(document ?? missing());
	return {
		...row,
		employee: s.employee,
		reason: s.reason,
		fromDepartment: s.fromDepartment,
		toDepartment: s.toDepartment,
		documentNo: s.documentNo
	};
}
export async function listClearances(actor: Actor, query: unknown = {}) {
	assertCan(actor, 'clearance:read');
	const { page, pageSize, employeeId, state, reason, search } = parse(listSchema, query);
	const term = { contains: search, mode: 'insensitive' as const };
	const where: Prisma.ItClearanceWhereInput = {
		state,
		reason,
		employeeId,
		...(search ? { employee: { OR: [{ name: term }, { employeeCode: term }] } } : {})
	};
	const [rows, total] = await prisma.$transaction([
		prisma.itClearance.findMany({
			where,
			select: caseSelect,
			orderBy: [{ openedAt: 'desc' }, { id: 'asc' }],
			take: pageSize,
			skip: (page - 1) * pageSize
		}),
		prisma.itClearance.count({ where })
	]);
	return {
		items: rows.map(summary),
		pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) }
	};
}
const asset = { select: { ...identity, code: true } };
const contract = { select: { ...identity, code: true } };
async function checklist(tx: DbTx, employeeId: string, resign: boolean) {
	// A dangling item still blocks, even if its loan status is inconsistent.
	const [loans, custody, seats, accounts, openShiftsCount] = await Promise.all([
		tx.loanItem.findMany({
			where: { loan: { borrowerId: employeeId }, returnedAt: null },
			select: { id: true, loanId: true, loan: { select: { status: true } }, asset }
		}),
		tx.assetAssignment.findMany({
			where: { employeeId, endedAt: null },
			select: { id: true, state: true, asset }
		}),
		tx.licenseSeatAssignment.findMany({
			where: { userId: employeeId, releasedAt: null },
			select: { id: true, contract }
		}),
		tx.employeeAccountAccess.findMany({
			where: { employeeId, revokedAt: null },
			select: { id: true, kind: true, systemName: true, accountIdentifier: true, accessScope: true }
		}),
		resign ? tx.shift.count({ where: { userId: employeeId, status: 'OPEN' } }) : 0
	]);
	const deviceSeats = await tx.licenseSeatAssignment.findMany({
		where: { releasedAt: null, assetId: { in: custody.map((c) => c.asset.id) } },
		select: { id: true, asset, contract }
	});
	const counts = {
		loans: loans.length,
		custody: custody.length,
		seats: seats.length,
		accounts: accounts.length
	};
	return {
		checkedAt: new Date().toISOString(),
		loans,
		custody,
		seats,
		accounts,
		deviceSeats,
		counts,
		openShiftsCount,
		clean: !openShiftsCount && Object.values(counts).every((n) => n === 0)
	};
}
export async function getClearance(actor: Actor, id: string) {
	assertCan(actor, 'clearance:read');
	return prisma.$transaction(
		async (tx) => {
			const row =
				(await tx.itClearance.findUnique({ where: { id }, select: caseSelect })) ?? missing();
			const snapshot = row.document ? frozen(row.document) : null;
			return {
				clearance: summary(row),
				snapshot,
				checklist:
					row.state === 'OPEN'
						? await checklist(tx, row.employeeId, row.reason === 'RESIGN')
						: snapshot
							? { counts: snapshot.counts, checkedAt: snapshot.checkedAt, clean: true }
							: null
			};
		},
		{ ...DEFAULT_TX_OPTIONS, isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }
	);
}
async function lockDepartments(tx: DbTx, from: string | null, to?: string | null) {
	await lockMasters(
		tx,
		[from, to].filter(Boolean).map((id) => 'department:' + id)
	);
	if (to && (to === from || !(await tx.department.count({ where: { id: to, isActive: true } }))))
		conflict('Departemen tujuan harus aktif dan berbeda dari asal.');
}
export async function openClearance(actor: Actor, body: unknown, ip?: string) {
	assertCan(actor, 'clearance:open');
	const input = parse(openSchema, body);
	const { employeeId, toDepartmentId, reason } = input;
	return execute(actor, 'clearance:open', employeeId, employeeId, input, ip, async (tx) => {
		await assertNoOpenClearance(tx, employeeId);
		const employee =
			(await tx.user.findUnique({
				where: { id: employeeId },
				select: { isActive: true, departmentId: true }
			})) ?? missing();
		if (!employee.isActive) conflict('Karyawan tidak aktif.');
		await lockDepartments(tx, employee.departmentId, toDepartmentId);
		return (
			await tx.itClearance.create({
				data: {
					employeeId,
					reason,
					openedById: actor.id,
					openedAt: new Date(),
					fromDepartmentId: employee.departmentId,
					toDepartmentId
				}
			})
		).id;
	});
}
async function subject(id: string) {
	return (
		(await prisma.itClearance.findUnique({ where: { id }, select: { employeeId: true } })) ??
		missing()
	).employeeId;
}
async function openCase(tx: DbTx, id: string, version?: number) {
	const row = (await tx.itClearance.findUnique({ where: { id } })) ?? missing();
	if (row.state !== 'OPEN' || (version !== undefined && row.version !== version))
		conflict('Kasus sudah berubah. Muat ulang.');
	return row;
}
export async function cancelClearance(actor: Actor, id: string, body: unknown, ip?: string) {
	assertCan(actor, 'clearance:cancel');
	const input = parse(cancelSchema, body);
	return execute(actor, 'clearance:cancel', await subject(id), id, input, ip, async (tx) => {
		const row = await openCase(tx, id, input.version);
		await tx.itClearance.update({
			where: { id, state: 'OPEN', version: row.version },
			data: {
				state: 'CANCELLED',
				version: { increment: 1 },
				closedById: actor.id,
				closedAt: new Date(),
				cancelReason: input.cancelReason
			}
		});
		return id;
	});
}

// L2 is already held. Discover and lock all reducing operations in canonical L3 order.
async function lockObligations(
	tx: DbTx,
	employeeId: string,
	from: string | null,
	to: string | null
) {
	const incoming = { receiverId: employeeId, documentNo: null };
	const [loans, pending] = await Promise.all([
		tx.loan.findMany({
			where: { borrowerId: employeeId, items: { some: { returnedAt: null } } },
			select: { id: true }
		}),
		tx.handover.findMany({ where: incoming, select: { loanId: true } })
	]);
	const ids = new Set([...loans.map((l) => l.id), ...pending.map((h) => h.loanId)]);
	for (const id of [...ids].sort()) await lockLoan(tx, id);
	await lockDepartments(tx, from, to);
	const held = await tx.assetAssignment.findMany({
		where: { employeeId, endedAt: null },
		select: { assetId: true }
	});
	const assets = held.map((a) => a.assetId);
	await lockCustodies(tx, assets);
	const grants = await tx.employeeAccountAccess.findMany({
		where: { employeeId, revokedAt: null },
		select: { systemName: true, accountIdentifier: true }
	});
	await lockAccountKeys(tx, grants.map(accountKey));
	const seats = await tx.licenseSeatAssignment.findMany({
		where: { releasedAt: null, OR: [{ userId: employeeId }, { assetId: { in: assets } }] },
		select: { contractId: true }
	});
	await lockContracts(
		tx,
		seats.map((s) => s.contractId)
	);
	return tx.handover.findMany({ where: incoming, select: { id: true, loanId: true } });
}
export async function finalizeClearance(actor: Actor, id: string, body: unknown, ip?: string) {
	assertCan(actor, 'clearance:read');
	const employeeId = await subject(id);
	assertCan(actor, 'clearance:finalize', { employeeId });
	const input = parse(finalizeSchema, body);
	let resigned = false;
	const result = await execute(
		actor,
		'clearance:finalize',
		employeeId,
		id,
		input,
		ip,
		async (tx) => {
			const row = await openCase(tx, id, input.version);
			const pending = await lockObligations(
				tx,
				employeeId,
				row.fromDepartmentId,
				row.toDepartmentId
			);
			const fresh = await openCase(tx, id, row.version);
			const user =
				(await tx.user.findUnique({
					where: { id: employeeId },
					select: { ...employeeFields, isActive: true, role: true, departmentId: true }
				})) ?? missing();
			if (!user.isActive || user.departmentId !== fresh.fromDepartmentId)
				conflict('Profil karyawan telah berubah.');
			const resign = fresh.reason === 'RESIGN';
			const check = await checklist(tx, employeeId, resign);
			if (!check.clean)
				throw new AppError(
					'USER_HOLDS_ASSETS',
					'Masih ada tanggungan atau shift terbuka.',
					{ counts: check.counts, openShiftsCount: check.openShiftsCount },
					409
				);
			if (resign) await validateUserChange(tx, user, { isActive: false });
			const now = new Date();
			for (const h of pending) {
				const changed = await tx.handover.updateMany({
					where: { id: h.id, receiverId: employeeId, documentNo: null },
					data: { documentNo: generateSupersededMarker(h.id) }
				});
				if (changed.count)
					await writeAuditLog(tx, {
						actorId: actor.id,
						action: 'HANDOVER_SUPERSEDED',
						entityType: 'Handover',
						entityId: h.id,
						after: { loanId: h.loanId, reason: 'IT_CLEARANCE' },
						ip
					});
			}
			const history = await tx.custodyEvent.findMany({
				where: { assignment: { employeeId, endedAt: { not: null } } },
				orderBy: [{ occurredAt: 'desc' }, { id: 'asc' }],
				select: {
					id: true,
					decisionRef: true,
					document: { select: { documentNo: true } }
				}
			});
			const references = history.flatMap((e) => [
				...(e.document ? [e.document.documentNo] : []),
				...(e.decisionRef ? [safeDecision(e.decisionRef, e.id)] : [])
			]);
			const [{ seq }] = await tx.$queryRaw<
				{ seq: bigint }[]
			>`SELECT nextval('clearance_doc_seq') AS seq`;
			const documentNo = 'CLR-' + wibDay(now).slice(0, 4) + '-' + String(seq).padStart(6, '0');
			const details = await tx.itClearance.findUniqueOrThrow({ where: { id }, select: caseSelect });
			const officer = await tx.user.findUniqueOrThrow({
				where: { id: actor.id },
				select: identity
			});
			const snapshot = clearanceSnapshot.parse({
				documentNo,
				companyName:
					process.env.COMPANY_NAME?.trim() || env.COMPANY_NAME?.trim() || 'IT Asset Management',
				employee: details.employee,
				officer,
				reason: fresh.reason,
				fromDepartment: details.fromDepartment,
				toDepartment: details.toDepartment,
				checkedAt: check.checkedAt,
				issuedAt: now.toISOString(),
				counts: check.counts,
				references
			});
			await tx.user.update({
				where: { id: employeeId, isActive: true, departmentId: fresh.fromDepartmentId },
				data: resign ? { isActive: false } : { departmentId: fresh.toDepartmentId }
			});
			if (resign) await revokeSessionsInTx(tx, actor.id, employeeId, ip);
			await writeAuditLog(tx, {
				actorId: actor.id,
				action: resign ? 'USER_DEACTIVATED' : 'USER_UPDATED',
				entityType: 'User',
				entityId: employeeId,
				before: { isActive: true, departmentId: fresh.fromDepartmentId },
				after: {
					isActive: !resign,
					departmentId: resign ? fresh.fromDepartmentId : fresh.toDepartmentId
				},
				ip
			});
			await tx.itClearance.update({
				where: { id, state: 'OPEN', version: fresh.version },
				data: { state: 'FINALIZED', closedAt: now, closedById: actor.id, version: { increment: 1 } }
			});
			const doc = await tx.clearanceDocument.create({
				data: {
					clearanceId: id,
					documentNo,
					templateVersion: 1,
					issuedById: actor.id,
					issuedAt: now,
					snapshot
				}
			});
			await writeAuditLog(tx, {
				actorId: actor.id,
				action: 'CLEARANCE_DOCUMENT_ISSUED',
				entityType: 'ClearanceDocument',
				entityId: doc.id,
				ip
			});
			resigned = resign;
			return id;
		}
	);
	if (resigned) clearRefreshGraceForUser(employeeId);
	const document = await prisma.clearanceDocument.findUniqueOrThrow({
		where: { clearanceId: id },
		select: { id: true, documentNo: true }
	});
	return { ...result, document };
}
function safeDecision(ref: string, id: string) {
	return /^[a-z0-9_/-]{1,60}$/i.test(ref) ? ref : 'Keputusan ' + id;
}
export async function downloadClearancePdf(
	actor: Actor,
	id: string,
	sessionId: string | null,
	ip?: string
) {
	assertCan(actor, 'clearance:document');
	if (!sessionId) throw new AppError('UNAUTHENTICATED', 'Sesi tidak ditemukan.');
	const doc =
		(await prisma.clearanceDocument.findUnique({ where: { clearanceId: id } })) ?? missing();
	const pdfBuffer = await renderClearancePdf(frozen(doc));
	await prisma.$transaction(async (tx) => {
		await lockUsers(tx, [actor.id]);
		const fresh = await tx.user.findUnique({
			where: { id: actor.id },
			select: { id: true, isActive: true, role: true }
		});
		assertCan(fresh, 'clearance:document');
		const sessions = await tx.$queryRaw<
			{ id: string }[]
		>`SELECT id FROM "Session" WHERE id=${sessionId} AND "userId"=${actor.id} AND "revokedAt" IS NULL AND "expiresAt" > (now() AT TIME ZONE 'UTC') FOR UPDATE`;
		if (!sessions.length) throw new AppError('UNAUTHENTICATED', 'Sesi tidak berlaku.');
		await writeAuditLog(tx, {
			actorId: actor.id,
			action: 'CLEARANCE_DOCUMENT_DOWNLOADED',
			entityType: 'ClearanceDocument',
			entityId: doc.id,
			ip
		});
	});
	return { documentNo: doc.documentNo, pdfBuffer };
}
