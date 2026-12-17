import { ordinaryAssetSelect } from '$lib/server/dto';
import { Prisma, type MaintenanceKind, type MaintenanceStatus } from '@prisma/client';
import type { z } from 'zod';
import { DEFAULT_TX_OPTIONS, writeAuditLog } from '$lib/server/audit';
import { prisma } from '$lib/server/db';
import { lockAdmin, requireActiveMasters } from './cmdbService';
import { lockMasters, lockEvidences, lockTicket, trackAssetRowLockInTest } from '$lib/server/locks';
import { assertCan, type PolicyUser } from '$lib/server/policy';
import { createEvidenceSignedUrl } from '$lib/server/storage';
import { isValidAssetStatusTransition } from '$lib/shared/enums';
import { AppError } from '$lib/shared/errors';
import type {
	completeMaintenanceTicketSchema,
	createMaintenanceTicketSchema,
	startMaintenanceTicketSchema
} from '$lib/shared/schemas/maintenance';

const MAINTENANCE_TICKET_INCLUDE = {
	asset: { select: { ...ordinaryAssetSelect, category: true, homeLocation: true } },
	openedBy: {
		select: { id: true, name: true, email: true, role: true }
	},
	sourceLoanItem: {
		include: {
			returnEvidence: { include: { location: true } },
			damageEvidence: { include: { location: true } }
		}
	},
	supportTicket: {
		select: { id: true, code: true, title: true, status: true }
	}
} satisfies Prisma.MaintenanceTicketInclude;

type MaintenanceTicketLoaded = Prisma.MaintenanceTicketGetPayload<{
	include: typeof MAINTENANCE_TICKET_INCLUDE;
}>;

function serializeMaintenanceTicket(ticket: MaintenanceTicketLoaded) {
	return {
		...ticket,
		cost: ticket.cost !== null ? Number(ticket.cost) : null,
		sourceLoanItem: ticket.sourceLoanItem
			? {
					...ticket.sourceLoanItem,
					returnSignedUrl: ticket.sourceLoanItem.returnEvidence
						? createEvidenceSignedUrl(
								ticket.sourceLoanItem.returnEvidence.id,
								ticket.sourceLoanItem.returnEvidence.imageKey
							).url
						: null,
					damageSignedUrl: ticket.sourceLoanItem.damageEvidence
						? createEvidenceSignedUrl(
								ticket.sourceLoanItem.damageEvidence.id,
								ticket.sourceLoanItem.damageEvidence.imageKey
							).url
						: null
				}
			: null
	};
}

function parseOptionalDate(raw: string | null | undefined, fieldLabel: string): Date | null {
	if (!raw) return null;
	const parsed = new Date(raw);
	if (Number.isNaN(parsed.getTime())) {
		throw new AppError('VALIDATION_ERROR', `${fieldLabel} tidak valid.`);
	}
	return parsed;
}

export async function listMaintenanceTickets(
	actor: PolicyUser | null | undefined,
	params: {
		page?: number;
		pageSize?: number;
		status?: MaintenanceStatus;
		kind?: MaintenanceKind;
		assetId?: string;
		search?: string;
	} = {}
) {
	assertCan(actor, 'maintenance:read');

	const page = Math.max(1, params.page ?? 1);
	const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 20));
	const skip = (page - 1) * pageSize;
	const q = params.search?.trim();

	const where: Prisma.MaintenanceTicketWhereInput = {
		...(params.status ? { status: params.status } : {}),
		...(params.kind ? { kind: params.kind } : {}),
		...(params.assetId ? { assetId: params.assetId } : {}),
		...(q
			? {
					OR: [
						{ problem: { contains: q, mode: 'insensitive' } },
						{ vendorName: { contains: q, mode: 'insensitive' } },
						{ asset: { code: { contains: q, mode: 'insensitive' } } },
						{ asset: { name: { contains: q, mode: 'insensitive' } } }
					]
				}
			: {})
	};

	const [total, tickets] = await Promise.all([
		prisma.maintenanceTicket.count({ where }),
		prisma.maintenanceTicket.findMany({
			where,
			orderBy: [{ status: 'asc' }, { priority: 'asc' }, { openedAt: 'desc' }],
			skip,
			take: pageSize,
			include: MAINTENANCE_TICKET_INCLUDE
		})
	]);

	return {
		items: tickets.map(serializeMaintenanceTicket),
		pagination: {
			page,
			pageSize,
			total,
			totalPages: Math.max(1, Math.ceil(total / pageSize))
		}
	};
}

export async function createMaintenanceTicket(
	actor: PolicyUser | null | undefined,
	input: z.infer<typeof createMaintenanceTicketSchema>,
	ip?: string
) {
	assertCan(actor, 'maintenance:create');

	const asset = await prisma.asset.findUnique({
		where: { id: input.assetId }
	});
	if (!asset) {
		throw new AppError('NOT_FOUND', 'Barang tidak ditemukan.');
	}

	if (asset.status === 'RETIRED') {
		throw new AppError(
			'INVALID_STATUS_TRANSITION',
			`Barang ${asset.code} sudah berstatus Afkir (RETIRED) dan tidak dapat dibuatkan tiket perbaikan baru.`,
			{ assetId: asset.id, status: asset.status },
			409
		);
	}

	if (input.sourceLoanItemId) {
		const sourceItem = await prisma.loanItem.findUnique({
			where: { id: input.sourceLoanItemId },
			select: { id: true, assetId: true }
		});
		if (!sourceItem || sourceItem.assetId !== input.assetId) {
			throw new AppError(
				'VALIDATION_ERROR',
				'Item peminjaman sumber (sourceLoanItemId) tidak ditemukan atau tidak cocok dengan barang ini.',
				{ field: 'sourceLoanItemId' }
			);
		}
	}

	const expectedDoneAt = parseOptionalDate(input.expectedDoneAt, 'Perkiraan tanggal selesai');

	const created = await prisma.$transaction(async (tx) => {
		const ticket = await tx.maintenanceTicket.create({
			data: {
				assetId: input.assetId,
				kind: input.kind ?? 'REPAIR',
				status: 'OPEN',
				problem: input.problem.trim(),
				priority: input.priority ?? 2,
				sourceLoanItemId: input.sourceLoanItemId ?? null,
				openedById: actor.id,
				expectedDoneAt
			},
			include: MAINTENANCE_TICKET_INCLUDE
		});

		if (input.supportTicketId) {
			const linkedSupport = await tx.supportTicket.findUnique({
				where: { id: input.supportTicketId },
				select: { id: true }
			});
			if (!linkedSupport) {
				throw new AppError('NOT_FOUND', 'Tiket helpdesk yang akan ditautkan tidak ditemukan.');
			}
			await tx.supportTicket.update({
				where: { id: input.supportTicketId },
				data: { maintenanceTicketId: ticket.id }
			});
		}

		await writeAuditLog(tx, {
			actorId: actor.id,
			action: 'MAINTENANCE_TICKET_OPENED',
			entityType: 'MaintenanceTicket',
			entityId: ticket.id,
			after: {
				assetId: ticket.assetId,
				assetCode: ticket.asset.code,
				assetStatusAtOpen: asset.status,
				kind: ticket.kind,
				status: ticket.status,
				priority: ticket.priority,
				problem: ticket.problem,
				sourceLoanItemId: ticket.sourceLoanItemId
			},
			ip: ip ?? null
		});

		return ticket;
	}, DEFAULT_TX_OPTIONS);

	return {
		ticket: serializeMaintenanceTicket(created)
	};
}

export async function startMaintenanceTicket(
	actor: PolicyUser | null | undefined,
	ticketId: string,
	input: z.infer<typeof startMaintenanceTicketSchema>,
	ip?: string
) {
	assertCan(actor, 'maintenance:manage');

	const vendorId = input.handler === 'VENDOR' ? input.vendorId : null;
	if (input.handler === 'VENDOR' && (!vendorId || !input.claimType))
		throw new AppError('VALIDATION_ERROR', 'Pilih vendor aktif dan jenis klaim.');
	const service = {
		vendorId,
		claimType: vendorId ? input.claimType : null,
		rmaNumber: vendorId ? input.rmaNumber : null
	};

	const now = new Date();
	const sentToVendorAt =
		input.handler === 'VENDOR'
			? (parseOptionalDate(input.sentToVendorAt, 'Tanggal kirim ke vendor') ?? now)
			: null;
	const expectedDoneAt = parseOptionalDate(input.expectedDoneAt, 'Perkiraan tanggal selesai');

	const updated = await prisma.$transaction(async (tx) => {
		await lockAdmin(tx, actor.id);
		await lockTicket(tx, ticketId);

		const existing = await tx.maintenanceTicket.findUnique({
			where: { id: ticketId },
			include: { asset: { select: ordinaryAssetSelect } }
		});
		if (!existing) {
			throw new AppError('NOT_FOUND', 'Tiket perbaikan tidak ditemukan.');
		}

		if (existing.status !== 'OPEN') {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				`Hanya tiket perbaikan berstatus OPEN yang dapat dimulai pengerjaannya (saat ini: ${existing.status}).`
			);
		}

		// BR-22: Servis berkala atau tiket perbaikan tidak boleh mengganggu pinjaman aktif; tunggu sampai barang kembali
		if (existing.asset.status === 'BORROWED' || existing.asset.status === 'PENDING_APPROVAL') {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				`Barang ${existing.asset.code} masih berstatus ${existing.asset.status}. Tunggu hingga barang dikembalikan sebelum memulai perbaikan (BR-22).`,
				{
					assetId: existing.assetId,
					assetCode: existing.asset.code,
					assetStatus: existing.asset.status
				},
				409
			);
		}

		if (!isValidAssetStatusTransition(existing.asset.status, 'IN_MAINTENANCE')) {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				`Barang ${existing.asset.code} berstatus ${existing.asset.status} dan tidak dapat dipindahkan ke IN_MAINTENANCE.`,
				{
					assetId: existing.assetId,
					from: existing.asset.status,
					to: 'IN_MAINTENANCE'
				},
				409
			);
		}

		const otherActiveTicketCount = await tx.maintenanceTicket.count({
			where: {
				assetId: existing.assetId,
				status: 'IN_PROGRESS',
				id: { not: ticketId }
			}
		});
		if (otherActiveTicketCount > 0) {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				`Barang ${existing.asset.code} sudah memiliki tiket perbaikan lain yang sedang berjalan.`,
				{ assetId: existing.assetId },
				409
			);
		}

		let vendorName: string | null = null;
		if (vendorId) {
			await requireActiveMasters(tx, null, vendorId);
			vendorName = (
				await tx.vendor.findUniqueOrThrow({ where: { id: vendorId }, select: { name: true } })
			).name;
		}
		const claimedTicket = await tx.maintenanceTicket.updateMany({
			where: {
				id: ticketId,
				status: 'OPEN'
			},
			data: {
				status: 'IN_PROGRESS',
				handler: input.handler,
				...service,
				vendorName,
				sentToVendorAt,
				...(expectedDoneAt !== null
					? { expectedDoneAt }
					: input.expectedDoneAt === null
						? { expectedDoneAt: null }
						: {})
			}
		});

		if (claimedTicket.count === 0) {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				'Tiket perbaikan sudah dimulai oleh proses lain.',
				{ ticketId },
				409
			);
		}

		trackAssetRowLockInTest(tx, existing.assetId);
		const claimedAsset = await tx.asset.updateMany({
			where: {
				id: existing.assetId,
				status: existing.asset.status,
				version: existing.asset.version
			},
			data: {
				status: 'IN_MAINTENANCE',
				version: { increment: 1 }
			}
		});

		if (claimedAsset.count === 0) {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				'Status atau versi barang berubah secara bersamaan. Muat ulang halaman lalu coba lagi.',
				{ assetId: existing.assetId },
				409
			);
		}

		const freshTicket = await tx.maintenanceTicket.findUniqueOrThrow({
			where: { id: ticketId },
			include: MAINTENANCE_TICKET_INCLUDE
		});

		await writeAuditLog(tx, {
			actorId: actor.id,
			action: 'MAINTENANCE_TICKET_STARTED',
			entityType: 'MaintenanceTicket',
			entityId: ticketId,
			before: { status: 'OPEN' },
			after: {
				status: 'IN_PROGRESS',
				handler: input.handler,
				...service,
				vendorName,
				sentToVendorAt: sentToVendorAt?.toISOString() ?? null,
				expectedDoneAt: freshTicket.expectedDoneAt?.toISOString() ?? null
			},
			ip: ip ?? null
		});

		await writeAuditLog(tx, {
			actorId: actor.id,
			action: 'ASSET_STATUS_CHANGED',
			entityType: 'Asset',
			entityId: existing.assetId,
			before: { status: existing.asset.status },
			after: {
				status: 'IN_MAINTENANCE',
				maintenanceTicketId: ticketId,
				handler: input.handler,
				vendorName
			},
			ip: ip ?? null
		});

		return freshTicket;
	}, DEFAULT_TX_OPTIONS);

	return {
		ticket: serializeMaintenanceTicket(updated)
	};
}

export async function completeMaintenanceTicket(
	actor: PolicyUser | null | undefined,
	ticketId: string,
	input: z.infer<typeof completeMaintenanceTicketSchema>,
	ip?: string
) {
	assertCan(actor, 'maintenance:manage');

	const now = new Date();
	if (
		!input.result?.trim() ||
		!['REPAIRED', 'RETIRED'].includes(input.outcome) ||
		(input.cost != null && (!Number.isFinite(input.cost) || input.cost < 0))
	)
		throw new AppError('VALIDATION_ERROR', 'Periksa hasil, keputusan dan biaya servis.');
	const enteredCost =
		input.cost !== undefined && input.cost !== null
			? new Prisma.Decimal(input.cost.toFixed(2))
			: null;
	const trimmedResult = input.result.trim();
	const nextAssetStatus = input.outcome === 'REPAIRED' ? 'AVAILABLE' : 'RETIRED';

	const updated = await prisma.$transaction(async (tx) => {
		await lockAdmin(tx, actor.id);
		await lockTicket(tx, ticketId);

		const existing = await tx.maintenanceTicket.findUnique({
			where: { id: ticketId },
			include: {
				gatePasses: { select: { direction: true } },
				asset: { select: { ...ordinaryAssetSelect, category: true } }
			}
		});
		if (!existing) {
			throw new AppError('NOT_FOUND', 'Tiket perbaikan tidak ditemukan.');
		}

		if (existing.status !== 'IN_PROGRESS') {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				`Hanya tiket perbaikan berstatus IN_PROGRESS yang dapat diselesaikan (saat ini: ${existing.status}).`
			);
		}

		const costDecimal = enteredCost ?? (existing.vendorId ? existing.cost : null);
		if (existing.vendorId) {
			await lockMasters(tx, ['vendor:' + existing.vendorId]);
			if (existing.receiptEvidenceId) await lockEvidences(tx, [existing.receiptEvidenceId]);
			if (!existing.rmaNumber?.trim() || !costDecimal)
				throw new AppError(
					'VALIDATION_ERROR',
					'Lengkapi nomor RMA dan biaya aktual (termasuk nol untuk garansi).'
				);
			const received =
				existing.returnedFromVendorAt && existing.gatePasses.some((p) => p.direction === 'IN');
			if (input.outcome === 'REPAIRED' && (!received || !existing.asset.serialNumber?.trim()))
				throw new AppError(
					'INVALID_STATUS_TRANSITION',
					'Nomor seri dan Surat Jalan Masuk wajib sebelum menyelesaikan perbaikan.'
				);
			if (
				input.outcome === 'RETIRED' &&
				!received &&
				(trimmedResult.length < 12 ||
					!/afkir|(?:tidak|tak) (?:di)?kembali|gagal (?:diservis|servis|diperbaiki)|tidak (?:dapat|bisa) diperbaiki|rusak total/i.test(
						trimmedResult
					))
			)
				throw new AppError(
					'VALIDATION_ERROR',
					'Jelaskan alasan afkir atau mengapa barang tidak kembali.'
				);
		}
		if (
			existing.asset.status !== 'IN_MAINTENANCE' ||
			!isValidAssetStatusTransition(existing.asset.status, nextAssetStatus)
		) {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				`Barang ${existing.asset.code} tidak dalam status IN_MAINTENANCE (saat ini: ${existing.asset.status}).`,
				{
					assetId: existing.assetId,
					from: existing.asset.status,
					to: nextAssetStatus
				},
				409
			);
		}

		const claimedTicket = await tx.maintenanceTicket.updateMany({
			where: {
				id: ticketId,
				status: 'IN_PROGRESS'
			},
			data: {
				status: 'DONE',
				outcome: input.outcome,
				cost: costDecimal,
				result: trimmedResult,
				completedAt: now
			}
		});

		if (claimedTicket.count === 0) {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				'Tiket perbaikan ini sudah diselesaikan oleh proses lain.',
				{ ticketId },
				409
			);
		}

		const intervalDays = existing.asset.category.maintenanceIntervalDays;
		const nextMaintenanceAt =
			input.outcome === 'REPAIRED'
				? intervalDays
					? new Date(now.getTime() + intervalDays * 86400_000)
					: existing.asset.nextMaintenanceAt
				: null;

		trackAssetRowLockInTest(tx, existing.assetId);
		const claimedAsset = await tx.asset.updateMany({
			where: {
				id: existing.assetId,
				status: 'IN_MAINTENANCE',
				version: existing.asset.version
			},
			data: {
				status: nextAssetStatus,
				...(input.outcome === 'REPAIRED'
					? {
							lastMaintenanceAt: now,
							nextMaintenanceAt
						}
					: {
							nextMaintenanceAt: null
						}),
				version: { increment: 1 }
			}
		});

		if (claimedAsset.count === 0) {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				'Status atau versi barang telah berubah secara bersamaan.',
				{ assetId: existing.assetId },
				409
			);
		}

		const freshTicket = await tx.maintenanceTicket.findUniqueOrThrow({
			where: { id: ticketId },
			include: MAINTENANCE_TICKET_INCLUDE
		});

		await writeAuditLog(tx, {
			actorId: actor.id,
			action: 'MAINTENANCE_TICKET_COMPLETED',
			entityType: 'MaintenanceTicket',
			entityId: ticketId,
			before: { status: 'IN_PROGRESS' },
			after: {
				status: 'DONE',
				outcome: input.outcome,
				cost: costDecimal !== null ? Number(costDecimal) : null,
				result: trimmedResult,
				completedAt: now.toISOString(),
				nextAssetStatus
			},
			ip: ip ?? null
		});

		await writeAuditLog(tx, {
			actorId: actor.id,
			action: 'ASSET_STATUS_CHANGED',
			entityType: 'Asset',
			entityId: existing.assetId,
			before: { status: 'IN_MAINTENANCE' },
			after: {
				status: nextAssetStatus,
				maintenanceTicketId: ticketId,
				outcome: input.outcome,
				...(input.outcome === 'REPAIRED'
					? {
							lastMaintenanceAt: now.toISOString(),
							nextMaintenanceAt: nextMaintenanceAt?.toISOString() ?? null
						}
					: {})
			},
			ip: ip ?? null
		});

		return freshTicket;
	}, DEFAULT_TX_OPTIONS);

	return {
		ticket: serializeMaintenanceTicket(updated)
	};
}
