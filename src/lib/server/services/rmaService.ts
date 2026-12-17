import { env } from '$env/dynamic/private';
import { runInTx, writeAuditLog, type DbTx } from '$lib/server/audit';
import { prisma } from '$lib/server/db';
import { lockTicket, lockMasters, lockEvidences, trackAssetRowLockInTest } from '$lib/server/locks';
import { assertCan, type PolicyUser } from '$lib/server/policy';
import { renderGatePass, type GatePassSnapshot } from '$lib/server/pdf/gatePass';
import { AppError } from '$lib/shared/errors';
import { issueGatePassSchema, updateRmaSchema } from '$lib/shared/schemas/maintenance';
import { lockAdmin } from './cmdbService';
import { validateAndAssertEvidenceUnused } from './evidenceService';

type Actor = PolicyUser | null | undefined;
const passFields = { id: true, documentNo: true, direction: true, issuedAt: true } as const;
const fields = {
	id: true,
	assetId: true,
	status: true,
	handler: true,
	vendorId: true,
	vendorName: true,
	rmaNumber: true,
	claimType: true,
	carrierName: true,
	carrierCompany: true,
	trackingNumber: true,
	sentToVendorAt: true,
	returnedFromVendorAt: true,
	serviceWarrantyExpiresAt: true,
	cost: true,
	costDetails: true,
	receiptEvidenceId: true,
	gatePasses: { select: passFields, orderBy: { issuedAt: 'asc' } }
} as const;

async function readRma(tx: DbTx, id: string) {
	const row = await tx.maintenanceTicket.findUnique({ where: { id }, select: fields });
	if (!row || row.handler !== 'VENDOR' || !row.vendorId)
		throw new AppError('NOT_FOUND', 'Tiket RMA vendor tidak ditemukan.');
	return { ...row, vendorId: row.vendorId, cost: row.cost?.toNumber() ?? null };
}

export async function getRma(actor: Actor, id: string) {
	assertCan(actor, 'maintenance:manage');
	return { ticket: await readRma(prisma, id) };
}

async function lockedRma(tx: DbTx, userId: string, id: string) {
	await lockAdmin(tx, userId);
	await lockTicket(tx, id);
	const ticket = await readRma(tx, id);
	await lockMasters(tx, ['vendor:' + ticket.vendorId]);
	return ticket;
}

function requireRunning(status: string) {
	if (status !== 'IN_PROGRESS')
		throw new AppError(
			'INVALID_STATUS_TRANSITION',
			'Hanya servis vendor yang sedang berjalan dapat diubah.'
		);
}

export async function updateRma(actor: Actor, id: string, body: unknown, ip?: string) {
	assertCan(actor, 'maintenance:manage');
	const data = updateRmaSchema.parse(body);
	return runInTx(undefined, async (tx) => {
		const ticket = await lockedRma(tx, actor.id, id);
		requireRunning(ticket.status);
		if (
			data.serviceWarrantyExpiresAt &&
			(!ticket.returnedFromVendorAt ||
				new Date(data.serviceWarrantyExpiresAt) < ticket.returnedFromVendorAt)
		)
			throw new AppError(
				'VALIDATION_ERROR',
				'Garansi servis harus berakhir setelah barang diterima.'
			);
		if (ticket.receiptEvidenceId) {
			await lockEvidences(tx, [ticket.receiptEvidenceId]);
			if (data.receiptEvidenceId && data.receiptEvidenceId !== ticket.receiptEvidenceId)
				throw new AppError('DUPLICATE_OPERATION', 'Nota sudah terpasang.');
		} else if (data.receiptEvidenceId) {
			await validateAndAssertEvidenceUnused(tx, {
				actor,
				evidenceIds: [data.receiptEvidenceId],
				expectedPurpose: 'MAINTENANCE',
				actionLabel: 'nota servis'
			});
		}
		await tx.maintenanceTicket.update({ where: { id }, data });
		await writeAuditLog(tx, {
			actorId: actor.id,
			entityType: 'MaintenanceTicket',
			entityId: id,
			action: 'RMA_UPDATED',
			after: { fields: Object.keys(data) },
			ip
		});
		return { ticket: await readRma(tx, id) };
	});
}

export async function issueGatePass(actor: Actor, ticketId: string, body: unknown, ip?: string) {
	assertCan(actor, 'gate_pass:issue');
	const input = issueGatePassSchema.parse(body);
	const { direction, carrierName, origin, destination } = input;
	const carrierCompany = input.carrierCompany ?? null;
	const returnedFromVendorAt =
		direction === 'IN' ? new Date(input.returnedFromVendorAt).toISOString() : null;
	const request = {
		direction,
		carrierName,
		carrierCompany,
		origin,
		destination,
		returnedFromVendorAt
	};
	return runInTx(undefined, async (tx) => {
		const ticket = await lockedRma(tx, actor.id, ticketId);
		const previous = ticket.gatePasses.find((p) => p.direction === direction);
		if (previous) {
			const { snapshot } = await tx.gatePass.findUniqueOrThrow({
				where: { id: previous.id },
				select: { snapshot: true }
			});
			const saved = snapshot as GatePassSnapshot;
			if (
				Object.keys(request).some(
					(key) => saved[key as keyof typeof request] !== request[key as keyof typeof request]
				)
			)
				throw new AppError(
					'DUPLICATE_OPERATION',
					'Surat arah ini sudah terbit dengan data berbeda.'
				);
			return { gatePass: previous, idempotentReplay: true };
		}
		requireRunning(ticket.status);
		const out = ticket.gatePasses.find((p) => p.direction === 'OUT');
		if (returnedFromVendorAt) {
			if (!out)
				throw new AppError(
					'INVALID_STATUS_TRANSITION',
					'Terbitkan Surat Jalan Keluar terlebih dahulu.'
				);
			if (!ticket.sentToVendorAt || new Date(returnedFromVendorAt) < ticket.sentToVendorAt)
				throw new AppError('VALIDATION_ERROR', 'Waktu penerimaan mendahului pengiriman.');
		}
		if (ticket.receiptEvidenceId) await lockEvidences(tx, [ticket.receiptEvidenceId]);
		trackAssetRowLockInTest(tx, ticket.assetId);
		const [asset] = await tx.$queryRaw<
			{ code: string; name: string; serialNumber: string | null }[]
		>`SELECT code,name,"serialNumber" FROM "Asset" WHERE id=${ticket.assetId} FOR UPDATE`;
		if (!asset?.serialNumber?.trim())
			throw new AppError('VALIDATION_ERROR', 'Lengkapi nomor seri aset sebelum menerbitkan surat.');
		const issuedAt = new Date();
		const year = new Intl.DateTimeFormat('en', {
			year: 'numeric',
			timeZone: 'Asia/Jakarta'
		}).format(issuedAt);
		const [seq] = await tx.$queryRaw<{ n: bigint }[]>`SELECT nextval('gate_pass_seq') AS n`;
		const documentNo = 'SJ-' + year + '-' + String(seq.n).padStart(6, '0');
		const snapshot: GatePassSnapshot = {
			...request,
			documentNo,
			ticketId,
			issuedAt: issuedAt.toISOString(),
			timeZone: 'Asia/Jakarta',
			companyName:
				process.env.COMPANY_NAME?.trim() ||
				env.COMPANY_NAME?.trim() ||
				'IT Asset Management (ITAM)',
			outDocumentNo: out?.documentNo ?? null,
			rmaNumber: ticket.rmaNumber,
			vendorName: ticket.vendorName ?? '-',
			assetCode: asset.code,
			assetName: asset.name,
			serialNumber: asset.serialNumber,
			quantity: 1,
			purpose: direction === 'OUT' ? 'Servis vendor' : 'Kembali dari servis'
		};
		await tx.maintenanceTicket.update({
			where: { id: ticketId },
			data: { carrierName, carrierCompany, returnedFromVendorAt }
		});
		const gatePass = await tx.gatePass.create({
			data: {
				ticketId,
				direction,
				documentNo,
				issuedAt,
				issuedById: actor.id,
				snapshot,
				templateVersion: 1
			},
			select: passFields
		});
		await writeAuditLog(tx, {
			actorId: actor.id,
			entityType: 'GatePass',
			entityId: gatePass.id,
			action: 'GATE_PASS_ISSUED',
			after: { ticketId, documentNo, direction },
			ip
		});
		return { gatePass, idempotentReplay: false };
	});
}

export async function downloadGatePass(actor: Actor, id: string, ip?: string) {
	assertCan(actor, 'gate_pass:document');
	const pass = await prisma.gatePass.findUnique({ where: { id } });
	if (!pass) throw new AppError('NOT_FOUND', 'Surat jalan tidak ditemukan.');
	const pdf = await renderGatePass(pass.snapshot as GatePassSnapshot, pass.templateVersion);
	await runInTx(undefined, async (tx) => {
		await lockAdmin(tx, actor.id);
		await writeAuditLog(tx, {
			actorId: actor.id,
			entityType: 'GatePass',
			entityId: id,
			action: 'GATE_PASS_DOWNLOADED',
			after: { documentNo: pass.documentNo, ticketId: pass.ticketId },
			ip
		});
	});
	return { pdf, documentNo: pass.documentNo };
}
