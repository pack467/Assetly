import { ordinaryAssetSelect } from '$lib/server/dto';
import { Prisma, type SupportTicketSource, type SupportTicketStatus } from '@prisma/client';
import type { z } from 'zod';
import { DEFAULT_TX_OPTIONS, writeAuditLog, type DbTx } from '$lib/server/audit';
import { prisma } from '$lib/server/db';
import { lockGlobalGuard, lockSyncOp, lockTicket } from '$lib/server/locks';
import { dispatchNotification, type DispatchNotificationOptions } from '$lib/server/notify';
import { assertCan, can, type PolicyUser } from '$lib/server/policy';
import { createEvidenceSignedUrl } from '$lib/server/storage';
import { SupportTicketPriorityLabels } from '$lib/shared/enums';
import { AppError } from '$lib/shared/errors';
import type {
	confirmSupportTicketSchema,
	createSupportTicketSchema,
	createTicketCategorySchema,
	createTicketFollowupSchema,
	createTicketTaskSchema,
	listSupportTicketsQuerySchema,
	listTicketCategoriesQuerySchema,
	updateSupportTicketSchema,
	updateTicketCategorySchema,
	updateTicketTaskSchema
} from '$lib/shared/schemas/helpdesk';
import {
	validateAndAssertEvidenceUnused,
	validateEvidenceOwnershipAndPurpose
} from './evidenceService';

const JAKARTA_YM_FORMATTER = new Intl.DateTimeFormat('en-CA', {
	timeZone: 'Asia/Jakarta',
	year: 'numeric',
	month: '2-digit'
});

function buildSupportTicketInclude(includePrivateFollowups: boolean) {
	return {
		category: true,
		requester: {
			select: { id: true, name: true, email: true, role: true }
		},
		createdBy: {
			select: { id: true, name: true, email: true, role: true }
		},
		assignedTo: {
			select: { id: true, name: true, email: true, role: true }
		},
		asset: { select: { ...ordinaryAssetSelect, category: true, homeLocation: true } },
		location: true,
		maintenanceTicket: {
			select: {
				id: true,
				kind: true,
				status: true,
				handler: true,
				vendorName: true,
				expectedDoneAt: true,
				outcome: true
			}
		},
		tasks: {
			orderBy: [{ sortOrder: 'asc' as const }, { createdAt: 'asc' as const }],
			include: {
				assignee: { select: { id: true, name: true, email: true, role: true } },
				createdBy: { select: { id: true, name: true, email: true, role: true } }
			}
		},
		followups: {
			...(includePrivateFollowups ? {} : { where: { isPrivate: false } }),
			orderBy: { createdAt: 'asc' as const },
			include: {
				author: { select: { id: true, name: true, email: true, role: true } },
				evidence: { include: { location: true } }
			}
		},
		evidences: {
			orderBy: { createdAt: 'asc' as const },
			include: {
				evidence: { include: { location: true } }
			}
		}
	} satisfies Prisma.SupportTicketInclude;
}

type SupportTicketFullLoaded = Prisma.SupportTicketGetPayload<{
	include: ReturnType<typeof buildSupportTicketInclude>;
}>;

export interface SupportTicketSlaSummary {
	isRespondOverdue: boolean;
	isResolveOverdue: boolean;
	respondRemainingMinutes: number;
	resolveRemainingMinutes: number;
	slaState: 'OK' | 'WARNING' | 'OVERDUE';
}

export function computeTicketSlaSummary(
	ticket: {
		status: SupportTicketStatus;
		firstRespondDueAt: Date;
		firstRespondedAt: Date | null;
		resolveDueAt: Date;
		solvedAt: Date | null;
		closedAt: Date | null;
	},
	now = new Date()
): SupportTicketSlaSummary {
	const isTerminalOrSolved =
		ticket.status === 'SOLVED' || ticket.status === 'CLOSED' || ticket.status === 'CANCELLED';

	const respondRef = ticket.firstRespondedAt ?? now;
	const resolveRef = ticket.solvedAt ?? ticket.closedAt ?? now;

	const respondRemainingMinutes = Math.round(
		(ticket.firstRespondDueAt.getTime() - respondRef.getTime()) / 60_000
	);
	const resolveRemainingMinutes = Math.round(
		(ticket.resolveDueAt.getTime() - resolveRef.getTime()) / 60_000
	);

	const isRespondOverdue =
		ticket.status === 'CANCELLED'
			? false
			: ticket.firstRespondedAt !== null
				? ticket.firstRespondedAt.getTime() > ticket.firstRespondDueAt.getTime()
				: now.getTime() > ticket.firstRespondDueAt.getTime();

	const isResolveOverdue =
		ticket.status === 'CANCELLED'
			? false
			: isTerminalOrSolved
				? resolveRef.getTime() > ticket.resolveDueAt.getTime()
				: now.getTime() > ticket.resolveDueAt.getTime();

	const isWarning =
		!isRespondOverdue &&
		!isResolveOverdue &&
		!isTerminalOrSolved &&
		((!ticket.firstRespondedAt && respondRemainingMinutes <= 15) || resolveRemainingMinutes <= 15);

	const slaState: 'OK' | 'WARNING' | 'OVERDUE' =
		isRespondOverdue || isResolveOverdue ? 'OVERDUE' : isWarning ? 'WARNING' : 'OK';

	return {
		isRespondOverdue,
		isResolveOverdue,
		respondRemainingMinutes,
		resolveRemainingMinutes,
		slaState
	};
}

export function formatSupportTicketRecord(
	ticket: SupportTicketFullLoaded,
	actor: PolicyUser | null | undefined,
	now = new Date()
) {
	const isStaff = actor?.role === 'ADMIN' || actor?.role === 'OFFICER';
	const visibleFollowups = (ticket.followups ?? [])
		.filter((f) => isStaff || !f.isPrivate)
		.map((f) => ({
			...f,
			evidenceSignedUrl:
				f.evidence && !f.evidence.purgedAt
					? createEvidenceSignedUrl(f.evidence.id, f.evidence.imageKey).url
					: null
		}));

	const formattedEvidences = (ticket.evidences ?? []).map((att) => ({
		...att,
		signedUrl: !att.evidence.purgedAt
			? createEvidenceSignedUrl(att.evidence.id, att.evidence.imageKey).url
			: null
	}));

	const totalSpentMinutes = (ticket.tasks ?? []).reduce((sum, t) => sum + (t.spentMinutes ?? 0), 0);

	return {
		...ticket,
		followups: visibleFollowups,
		evidences: formattedEvidences,
		totalSpentMinutes,
		sla: computeTicketSlaSummary(ticket, now)
	};
}

export async function generateNextSupportTicketCode(tx: DbTx, now = new Date()): Promise<string> {
	await lockGlobalGuard(tx, 'ticket_code_seq');

	const parts = JAKARTA_YM_FORMATTER.formatToParts(now);
	const year = parts.find((p) => p.type === 'year')?.value ?? String(now.getUTCFullYear());
	const month =
		parts.find((p) => p.type === 'month')?.value ?? String(now.getUTCMonth() + 1).padStart(2, '0');
	const prefix = `TKT-${year}${month}-`;

	const existingCodes = await tx.supportTicket.findMany({
		where: { code: { startsWith: prefix } },
		select: { code: true }
	});

	let maxSeq = 0;
	for (const row of existingCodes) {
		const suffixStr = row.code.slice(prefix.length);
		const num = parseInt(suffixStr, 10);
		if (!Number.isNaN(num) && num > maxSeq) {
			maxSeq = num;
		}
	}

	return `${prefix}${String(maxSeq + 1).padStart(4, '0')}`;
}

export async function listTicketCategories(
	actor: PolicyUser | null | undefined,
	query: z.infer<typeof listTicketCategoriesQuerySchema> = {}
) {
	assertCan(actor, 'asset:read');

	const onlyActive = query.onlyActive === 'true';

	const items = await prisma.ticketCategory.findMany({
		where: onlyActive ? { isActive: true } : {},
		orderBy: [{ isActive: 'desc' }, { name: 'asc' }]
	});

	if (!can(actor, 'helpdesk:work')) {
		return { items };
	}

	const [staffUsers, requesterUsers] = await Promise.all([
		prisma.user.findMany({
			where: {
				isActive: true,
				role: { in: ['ADMIN', 'OFFICER'] }
			},
			select: { id: true, name: true, role: true },
			orderBy: [{ role: 'asc' }, { name: 'asc' }]
		}),
		prisma.user.findMany({
			where: { isActive: true },
			select: { id: true, name: true, email: true, role: true },
			orderBy: { name: 'asc' },
			take: 5000
		})
	]);

	return { items, staffUsers, requesterUsers };
}

export async function createTicketCategory(
	actor: PolicyUser | null | undefined,
	input: z.infer<typeof createTicketCategorySchema>,
	ip?: string
) {
	assertCan(actor, 'helpdesk:category_manage');

	const trimmedName = input.name.trim();
	const existing = await prisma.ticketCategory.findFirst({
		where: {
			name: { equals: trimmedName, mode: 'insensitive' }
		},
		select: { id: true, name: true }
	});
	if (existing) {
		throw new AppError(
			'DUPLICATE_OPERATION',
			`Kategori tiket "${existing.name}" sudah terdaftar.`,
			{ field: 'name' }
		);
	}

	try {
		const category = await prisma.$transaction(async (tx) => {
			const created = await tx.ticketCategory.create({
				data: {
					name: trimmedName,
					defaultType: input.defaultType ?? 'INCIDENT',
					responseSlaMinutes: input.responseSlaMinutes ?? 60,
					resolveSlaMinutes: input.resolveSlaMinutes ?? 480,
					isActive: input.isActive ?? true
				}
			});

			await writeAuditLog(tx, {
				actorId: actor.id,
				action: 'TICKET_CATEGORY_CREATED',
				entityType: 'TicketCategory',
				entityId: created.id,
				after: {
					name: created.name,
					defaultType: created.defaultType,
					responseSlaMinutes: created.responseSlaMinutes,
					resolveSlaMinutes: created.resolveSlaMinutes,
					isActive: created.isActive
				},
				ip: ip ?? null
			});

			return created;
		}, DEFAULT_TX_OPTIONS);

		return { category };
	} catch (err) {
		if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
			throw new AppError(
				'DUPLICATE_OPERATION',
				`Kategori tiket "${trimmedName}" sudah terdaftar.`,
				{ field: 'name' }
			);
		}
		throw err;
	}
}

export async function updateTicketCategory(
	actor: PolicyUser | null | undefined,
	categoryId: string,
	input: z.infer<typeof updateTicketCategorySchema>,
	ip?: string
) {
	assertCan(actor, 'helpdesk:category_manage');

	const existing = await prisma.ticketCategory.findUnique({
		where: { id: categoryId }
	});
	if (!existing) {
		throw new AppError('NOT_FOUND', 'Kategori tiket tidak ditemukan.');
	}

	const nextRespond = input.responseSlaMinutes ?? existing.responseSlaMinutes;
	const nextResolve = input.resolveSlaMinutes ?? existing.resolveSlaMinutes;
	if (nextResolve < nextRespond) {
		throw new AppError(
			'VALIDATION_ERROR',
			'Target SLA penyelesaian tidak boleh lebih singkat daripada SLA respon pertama.',
			{ field: 'resolveSlaMinutes' }
		);
	}

	const trimmedName = input.name?.trim();
	if (trimmedName && trimmedName.toLowerCase() !== existing.name.toLowerCase()) {
		const dup = await prisma.ticketCategory.findFirst({
			where: {
				id: { not: categoryId },
				name: { equals: trimmedName, mode: 'insensitive' }
			},
			select: { id: true, name: true }
		});
		if (dup) {
			throw new AppError('DUPLICATE_OPERATION', `Kategori tiket "${dup.name}" sudah digunakan.`, {
				field: 'name'
			});
		}
	}

	const category = await prisma.$transaction(async (tx) => {
		const updated = await tx.ticketCategory.update({
			where: { id: categoryId },
			data: {
				...(trimmedName !== undefined ? { name: trimmedName } : {}),
				...(input.defaultType !== undefined ? { defaultType: input.defaultType } : {}),
				...(input.responseSlaMinutes !== undefined
					? { responseSlaMinutes: input.responseSlaMinutes }
					: {}),
				...(input.resolveSlaMinutes !== undefined
					? { resolveSlaMinutes: input.resolveSlaMinutes }
					: {}),
				...(input.isActive !== undefined ? { isActive: input.isActive } : {})
			}
		});

		await writeAuditLog(tx, {
			actorId: actor.id,
			action: 'TICKET_CATEGORY_UPDATED',
			entityType: 'TicketCategory',
			entityId: updated.id,
			before: {
				name: existing.name,
				defaultType: existing.defaultType,
				responseSlaMinutes: existing.responseSlaMinutes,
				resolveSlaMinutes: existing.resolveSlaMinutes,
				isActive: existing.isActive
			},
			after: {
				name: updated.name,
				defaultType: updated.defaultType,
				responseSlaMinutes: updated.responseSlaMinutes,
				resolveSlaMinutes: updated.resolveSlaMinutes,
				isActive: updated.isActive
			},
			ip: ip ?? null
		});

		return updated;
	}, DEFAULT_TX_OPTIONS);

	return { category };
}

export async function createSupportTicket(
	actor: PolicyUser | null | undefined,
	input: z.infer<typeof createSupportTicketSchema>,
	ip?: string,
	notifyOptions?: DispatchNotificationOptions
) {
	if (!actor || actor.isActive === false) {
		throw new AppError('UNAUTHENTICATED', 'Sesi login tidak valid.');
	}

	const targetRequesterId = input.requesterId ?? actor.id;
	assertCan(actor, 'helpdesk:create', { requesterId: targetRequesterId });

	const isStaff = actor.role === 'ADMIN' || actor.role === 'OFFICER';
	const includeSpec = buildSupportTicketInclude(isStaff);

	if (input.clientOpId) {
		const existingByOp = await prisma.supportTicket.findUnique({
			where: { clientOpId: input.clientOpId },
			include: includeSpec
		});
		if (existingByOp) {
			if (existingByOp.requesterId !== targetRequesterId && existingByOp.createdById !== actor.id) {
				throw new AppError(
					'DUPLICATE_OPERATION',
					'clientOpId sudah digunakan oleh tiket pengguna lain.'
				);
			}
			return {
				ticket: formatSupportTicketRecord(existingByOp, actor),
				idempotentReplay: true
			};
		}
	}

	const [category, requesterUser] = await Promise.all([
		prisma.ticketCategory.findUnique({ where: { id: input.categoryId } }),
		prisma.user.findUnique({
			where: { id: targetRequesterId },
			select: { id: true, name: true, isActive: true }
		})
	]);

	if (!category || !category.isActive) {
		throw new AppError(
			'VALIDATION_ERROR',
			category ? 'Kategori tiket ini sudah dinonaktifkan.' : 'Kategori tiket tidak ditemukan.',
			{ field: 'categoryId' }
		);
	}

	if (!requesterUser || !requesterUser.isActive) {
		throw new AppError('VALIDATION_ERROR', 'Akun pelapor tidak ditemukan atau sudah tidak aktif.', {
			field: 'requesterId'
		});
	}

	if (input.assignedToId) {
		if (!can(actor, 'helpdesk:work')) {
			throw new AppError(
				'FORBIDDEN',
				'Hanya teknisi IT atau Admin yang dapat menetapkan PIC teknisi.'
			);
		}
		const assignee = await prisma.user.findUnique({
			where: { id: input.assignedToId },
			select: { id: true, role: true, isActive: true }
		});
		if (
			!assignee ||
			!assignee.isActive ||
			(assignee.role !== 'ADMIN' && assignee.role !== 'OFFICER')
		) {
			throw new AppError(
				'VALIDATION_ERROR',
				'Teknisi PIC harus berupa pengguna aktif dengan peran ADMIN atau OFFICER.',
				{ field: 'assignedToId' }
			);
		}
	}

	let resolvedLocationId = input.locationId ?? null;
	if (input.assetId) {
		const asset = await prisma.asset.findUnique({
			where: { id: input.assetId },
			select: { id: true, homeLocationId: true }
		});
		if (!asset) {
			throw new AppError('NOT_FOUND', 'Barang yang dipilih pada tiket tidak ditemukan.');
		}
		if (!resolvedLocationId && asset.homeLocationId) {
			resolvedLocationId = asset.homeLocationId;
		}
	}

	if (resolvedLocationId) {
		const loc = await prisma.location.findUnique({
			where: { id: resolvedLocationId },
			select: { id: true }
		});
		if (!loc) {
			throw new AppError('VALIDATION_ERROR', 'Lokasi pada tiket tidak ditemukan.', {
				field: 'locationId'
			});
		}
	}

	const evidenceId = input.evidenceId?.trim() || null;
	if (evidenceId) {
		const evRow = await prisma.evidence.findUnique({ where: { id: evidenceId } });
		if (!evRow) {
			throw new AppError('EVIDENCE_REQUIRED', 'Foto bukti lampiran tiket tidak ditemukan.');
		}
		validateEvidenceOwnershipAndPurpose({
			evidences: [evRow],
			actor,
			expectedPurpose: 'TICKET',
			actionLabel: 'lampiran tiket helpdesk'
		});
	}

	const now = new Date();
	const firstRespondDueAt = new Date(now.getTime() + category.responseSlaMinutes * 60_000);
	const resolveDueAt = new Date(now.getTime() + category.resolveSlaMinutes * 60_000);
	const ticketType = input.type ?? category.defaultType;
	const ticketSource: SupportTicketSource =
		targetRequesterId !== actor.id ? 'ON_BEHALF' : (input.source ?? 'MOBILE_APP');

	const txResult = await prisma.$transaction(async (tx) => {
		if (input.clientOpId) {
			await lockSyncOp(tx, input.clientOpId);
			const existingInTx = await tx.supportTicket.findUnique({
				where: { clientOpId: input.clientOpId },
				include: includeSpec
			});
			if (existingInTx) {
				return { ticket: existingInTx, idempotentReplay: true };
			}
		}

		const code = await generateNextSupportTicketCode(tx, now);

		if (evidenceId) {
			await validateAndAssertEvidenceUnused(tx, {
				actor,
				evidenceIds: [evidenceId],
				expectedPurpose: 'TICKET',
				actionLabel: 'lampiran tiket helpdesk'
			});
		}

		const created = await tx.supportTicket.create({
			data: {
				code,
				type: ticketType,
				status: 'NEW',
				source: ticketSource,
				priority: input.priority ?? 2,
				categoryId: category.id,
				title: input.title.trim(),
				description: input.description.trim(),
				requesterId: targetRequesterId,
				createdById: actor.id,
				assignedToId: input.assignedToId ?? null,
				assetId: input.assetId ?? null,
				locationId: resolvedLocationId,
				firstRespondDueAt,
				resolveDueAt,
				clientOpId: input.clientOpId ?? null,
				...(evidenceId
					? {
							evidences: {
								create: {
									evidenceId,
									caption: input.evidenceCaption?.trim() || null
								}
							}
						}
					: {})
			},
			include: includeSpec
		});

		await writeAuditLog(tx, {
			actorId: actor.id,
			action: 'SUPPORT_TICKET_CREATED',
			entityType: 'SupportTicket',
			entityId: created.id,
			after: {
				code: created.code,
				type: created.type,
				source: created.source,
				priority: created.priority,
				categoryId: created.categoryId,
				requesterId: created.requesterId,
				assetId: created.assetId,
				firstRespondDueAt: created.firstRespondDueAt.toISOString(),
				resolveDueAt: created.resolveDueAt.toISOString()
			},
			ip: ip ?? null
		});

		return { ticket: created, idempotentReplay: false };
	}, DEFAULT_TX_OPTIONS);

	// Kirim notifikasi instan ke Telegram & WhatsApp Grup IT bila tiket baru berprioritas 1 (Urgent)
	if (!txResult.idempotentReplay && txResult.ticket.priority === 1) {
		const urgentTicket = txResult.ticket;
		const subject = `[URGENT] Tiket Baru ${urgentTicket.code}: ${urgentTicket.title}`;
		const body = `Tiket prioritas ${SupportTicketPriorityLabels[1]} baru masuk.\nNomor: ${urgentTicket.code}\nPelapor: ${requesterUser.name}\nKategori: ${category.name}\nKeluhan: ${urgentTicket.title}`;

		for (const ch of ['TELEGRAM', 'WHATSAPP'] as const) {
			await dispatchNotification(
				{
					dedupeKey: `TICKET_URGENT_CREATED:${ch}:${urgentTicket.id}`,
					eventType: 'TICKET_URGENT_CREATED',
					channel: ch,
					subject,
					body
				},
				notifyOptions
			);
		}
	}

	return {
		ticket: formatSupportTicketRecord(txResult.ticket, actor, now),
		idempotentReplay: txResult.idempotentReplay
	};
}

export async function listSupportTickets(
	actor: PolicyUser | null | undefined,
	params: z.infer<typeof listSupportTicketsQuerySchema>
) {
	assertCan(actor, 'helpdesk:read');

	const page = Math.max(1, params.page ?? 1);
	const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 20));
	const skip = (page - 1) * pageSize;
	const now = new Date();
	const isStaff = actor.role === 'ADMIN' || actor.role === 'OFFICER';
	const q = params.search?.trim();

	const where: Prisma.SupportTicketWhereInput = {
		...(isStaff ? {} : { requesterId: actor.id }),
		...(params.status ? { status: params.status } : {}),
		...(params.type ? { type: params.type } : {}),
		...(params.priority ? { priority: params.priority } : {}),
		...(params.categoryId ? { categoryId: params.categoryId } : {}),
		...(params.assignedToId ? { assignedToId: params.assignedToId } : {}),
		...(params.assetId ? { assetId: params.assetId } : {}),
		...(params.overdueSlaOnly === 'true'
			? {
					status: { in: ['NEW', 'IN_PROGRESS', 'ON_HOLD'] },
					OR: [
						{ firstRespondedAt: null, firstRespondDueAt: { lt: now } },
						{ resolveDueAt: { lt: now } }
					]
				}
			: {}),
		...(q
			? {
					OR: [
						{ code: { contains: q, mode: 'insensitive' } },
						{ title: { contains: q, mode: 'insensitive' } },
						{ description: { contains: q, mode: 'insensitive' } },
						{ asset: { code: { contains: q, mode: 'insensitive' } } },
						{ requester: { name: { contains: q, mode: 'insensitive' } } }
					]
				}
			: {})
	};

	const includeSpec = buildSupportTicketInclude(isStaff);

	const [total, rows] = await Promise.all([
		prisma.supportTicket.count({ where }),
		prisma.supportTicket.findMany({
			where,
			orderBy: [{ priority: 'asc' }, { createdAt: 'desc' }],
			skip,
			take: pageSize,
			include: includeSpec
		})
	]);

	return {
		items: rows.map((row) => formatSupportTicketRecord(row, actor, now)),
		pagination: {
			page,
			pageSize,
			total,
			totalPages: Math.max(1, Math.ceil(total / pageSize))
		}
	};
}

export async function getSupportTicketDetail(
	actor: PolicyUser | null | undefined,
	ticketId: string
) {
	if (!actor || actor.isActive === false) {
		throw new AppError('UNAUTHENTICATED', 'Sesi login tidak valid.');
	}

	const isStaff = actor.role === 'ADMIN' || actor.role === 'OFFICER';
	const ticket = await prisma.supportTicket.findUnique({
		where: { id: ticketId },
		include: buildSupportTicketInclude(isStaff)
	});

	if (!ticket) {
		throw new AppError('NOT_FOUND', 'Tiket helpdesk tidak ditemukan.');
	}

	assertCan(actor, 'helpdesk:read', { requesterId: ticket.requesterId });

	return {
		ticket: formatSupportTicketRecord(ticket, actor)
	};
}

export async function updateSupportTicket(
	actor: PolicyUser | null | undefined,
	ticketId: string,
	input: z.infer<typeof updateSupportTicketSchema>,
	ip?: string
) {
	assertCan(actor, 'helpdesk:work');

	if (input.assignedToId) {
		const assignee = await prisma.user.findUnique({
			where: { id: input.assignedToId },
			select: { id: true, role: true, isActive: true }
		});
		if (
			!assignee ||
			!assignee.isActive ||
			(assignee.role !== 'ADMIN' && assignee.role !== 'OFFICER')
		) {
			throw new AppError(
				'VALIDATION_ERROR',
				'Teknisi PIC harus berupa pengguna aktif dengan peran ADMIN atau OFFICER.',
				{ field: 'assignedToId' }
			);
		}
	}

	if (input.maintenanceTicketId) {
		const maint = await prisma.maintenanceTicket.findUnique({
			where: { id: input.maintenanceTicketId },
			select: { id: true }
		});
		if (!maint) {
			throw new AppError('NOT_FOUND', 'Tiket perbaikan aset yang akan ditautkan tidak ditemukan.');
		}
	}

	const evidenceId = input.evidenceId?.trim() || null;
	if (evidenceId) {
		const evRow = await prisma.evidence.findUnique({ where: { id: evidenceId } });
		if (!evRow) {
			throw new AppError('EVIDENCE_REQUIRED', 'Foto bukti pengerjaan tiket tidak ditemukan.');
		}
		validateEvidenceOwnershipAndPurpose({
			evidences: [evRow],
			actor,
			expectedPurpose: 'TICKET',
			actionLabel: 'pengerjaan tiket helpdesk'
		});
	}

	const now = new Date();
	const includeSpec = buildSupportTicketInclude(true);

	const updated = await prisma.$transaction(async (tx) => {
		// Kunci L3c (ticket) sebelum L4 (evidence) sesuai hierarki L0->L5
		await lockTicket(tx, ticketId);

		const existing = await tx.supportTicket.findUnique({
			where: { id: ticketId }
		});
		if (!existing) {
			throw new AppError('NOT_FOUND', 'Tiket helpdesk tidak ditemukan.');
		}

		if (existing.status === 'CLOSED' || existing.status === 'CANCELLED') {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				`Tiket berstatus ${existing.status} sudah bersifat final dan tidak dapat diubah lagi.`
			);
		}

		if (evidenceId) {
			await validateAndAssertEvidenceUnused(tx, {
				actor,
				evidenceIds: [evidenceId],
				expectedPurpose: 'TICKET',
				actionLabel: 'pengerjaan tiket helpdesk'
			});
		}

		const shouldStampFirstResponse =
			existing.firstRespondedAt === null &&
			(input.status !== undefined ||
				input.assignedToId !== undefined ||
				input.maintenanceTicketId !== undefined ||
				evidenceId !== null);

		const nextStatus = input.status ?? existing.status;

		const fresh = await tx.supportTicket.update({
			where: { id: ticketId },
			data: {
				...(input.assignedToId !== undefined ? { assignedToId: input.assignedToId } : {}),
				...(input.priority !== undefined ? { priority: input.priority } : {}),
				...(input.status !== undefined ? { status: input.status } : {}),
				...(input.maintenanceTicketId !== undefined
					? { maintenanceTicketId: input.maintenanceTicketId }
					: {}),
				...(shouldStampFirstResponse ? { firstRespondedAt: now } : {}),
				...(nextStatus === 'SOLVED' && input.solutionSummary
					? {
							solvedAt: existing.status === 'SOLVED' && existing.solvedAt ? existing.solvedAt : now,
							solutionSummary: input.solutionSummary.trim()
						}
					: {}),
				...(nextStatus === 'CANCELLED' ? { closedAt: now } : {}),
				...(evidenceId
					? {
							evidences: {
								create: {
									evidenceId,
									caption: input.evidenceCaption?.trim() || null
								}
							}
						}
					: {})
			},
			include: includeSpec
		});

		await writeAuditLog(tx, {
			actorId: actor.id,
			action: 'SUPPORT_TICKET_UPDATED',
			entityType: 'SupportTicket',
			entityId: ticketId,
			before: {
				status: existing.status,
				priority: existing.priority,
				assignedToId: existing.assignedToId,
				maintenanceTicketId: existing.maintenanceTicketId,
				firstRespondedAt: existing.firstRespondedAt?.toISOString() ?? null
			},
			after: {
				status: fresh.status,
				priority: fresh.priority,
				assignedToId: fresh.assignedToId,
				maintenanceTicketId: fresh.maintenanceTicketId,
				firstRespondedAt: fresh.firstRespondedAt?.toISOString() ?? null,
				solutionSummary: fresh.solutionSummary
			},
			ip: ip ?? null
		});

		return fresh;
	}, DEFAULT_TX_OPTIONS);

	return {
		ticket: formatSupportTicketRecord(updated, actor, now)
	};
}

export async function createTicketTask(
	actor: PolicyUser | null | undefined,
	ticketId: string,
	input: z.infer<typeof createTicketTaskSchema>,
	ip?: string
) {
	assertCan(actor, 'helpdesk:work');

	if (input.assigneeId) {
		const assignee = await prisma.user.findUnique({
			where: { id: input.assigneeId },
			select: { id: true, role: true, isActive: true }
		});
		if (
			!assignee ||
			!assignee.isActive ||
			(assignee.role !== 'ADMIN' && assignee.role !== 'OFFICER')
		) {
			throw new AppError(
				'VALIDATION_ERROR',
				'PIC Sub-Task harus berupa pengguna aktif dengan peran ADMIN atau OFFICER.',
				{ field: 'assigneeId' }
			);
		}
	}

	const now = new Date();

	const task = await prisma.$transaction(async (tx) => {
		await lockTicket(tx, ticketId);

		const existingTicket = await tx.supportTicket.findUnique({
			where: { id: ticketId },
			select: { id: true, status: true, firstRespondedAt: true }
		});
		if (!existingTicket) {
			throw new AppError('NOT_FOUND', 'Tiket helpdesk tidak ditemukan.');
		}
		if (existingTicket.status === 'CLOSED' || existingTicket.status === 'CANCELLED') {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				`Tidak dapat menambah Sub-Task pada tiket yang sudah ${existingTicket.status}.`
			);
		}

		const currentTaskCount = await tx.ticketTask.count({
			where: { ticketId }
		});

		const createdTask = await tx.ticketTask.create({
			data: {
				ticketId,
				title: input.title.trim(),
				description: input.description?.trim() || null,
				status: input.status ?? 'TODO',
				assigneeId: input.assigneeId ?? null,
				spentMinutes: input.spentMinutes ?? 0,
				sortOrder: input.sortOrder ?? currentTaskCount + 1,
				completedAt: input.status === 'DONE' ? now : null,
				createdById: actor.id
			},
			include: {
				assignee: { select: { id: true, name: true, email: true, role: true } },
				createdBy: { select: { id: true, name: true, email: true, role: true } }
			}
		});

		if (existingTicket.firstRespondedAt === null) {
			await tx.supportTicket.update({
				where: { id: ticketId },
				data: {
					firstRespondedAt: now,
					...(existingTicket.status === 'NEW' ? { status: 'IN_PROGRESS' } : {})
				}
			});
		}

		await writeAuditLog(tx, {
			actorId: actor.id,
			action: 'TICKET_TASK_CREATED',
			entityType: 'TicketTask',
			entityId: createdTask.id,
			after: {
				ticketId,
				title: createdTask.title,
				status: createdTask.status,
				assigneeId: createdTask.assigneeId,
				spentMinutes: createdTask.spentMinutes
			},
			ip: ip ?? null
		});

		return createdTask;
	}, DEFAULT_TX_OPTIONS);

	return { task };
}

export async function updateTicketTask(
	actor: PolicyUser | null | undefined,
	ticketId: string,
	taskId: string,
	input: z.infer<typeof updateTicketTaskSchema>,
	ip?: string
) {
	assertCan(actor, 'helpdesk:work');

	if (input.assigneeId) {
		const assignee = await prisma.user.findUnique({
			where: { id: input.assigneeId },
			select: { id: true, role: true, isActive: true }
		});
		if (
			!assignee ||
			!assignee.isActive ||
			(assignee.role !== 'ADMIN' && assignee.role !== 'OFFICER')
		) {
			throw new AppError(
				'VALIDATION_ERROR',
				'PIC Sub-Task harus berupa pengguna aktif dengan peran ADMIN atau OFFICER.',
				{ field: 'assigneeId' }
			);
		}
	}

	const now = new Date();

	const task = await prisma.$transaction(async (tx) => {
		await lockTicket(tx, ticketId);

		const existingTicket = await tx.supportTicket.findUnique({
			where: { id: ticketId },
			select: { id: true, status: true }
		});
		if (!existingTicket) {
			throw new AppError('NOT_FOUND', 'Tiket helpdesk tidak ditemukan.');
		}
		if (existingTicket.status === 'CLOSED' || existingTicket.status === 'CANCELLED') {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				`Tidak dapat mengubah Sub-Task pada tiket yang sudah ${existingTicket.status}.`
			);
		}

		const existingTask = await tx.ticketTask.findUnique({
			where: { id: taskId }
		});
		if (!existingTask || existingTask.ticketId !== ticketId) {
			throw new AppError('NOT_FOUND', 'Sub-Task teknisi tidak ditemukan pada tiket ini.');
		}

		const nextStatus = input.status ?? existingTask.status;
		const nextCompletedAt =
			nextStatus === 'DONE'
				? (existingTask.completedAt ?? now)
				: nextStatus === 'TODO' || nextStatus === 'IN_PROGRESS'
					? null
					: existingTask.completedAt;

		const updatedTask = await tx.ticketTask.update({
			where: { id: taskId },
			data: {
				...(input.title !== undefined ? { title: input.title.trim() } : {}),
				...(input.description !== undefined
					? { description: input.description?.trim() || null }
					: {}),
				...(input.status !== undefined ? { status: input.status } : {}),
				...(input.assigneeId !== undefined ? { assigneeId: input.assigneeId } : {}),
				...(input.spentMinutes !== undefined ? { spentMinutes: input.spentMinutes } : {}),
				...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
				completedAt: nextCompletedAt
			},
			include: {
				assignee: { select: { id: true, name: true, email: true, role: true } },
				createdBy: { select: { id: true, name: true, email: true, role: true } }
			}
		});

		await writeAuditLog(tx, {
			actorId: actor.id,
			action: 'TICKET_TASK_UPDATED',
			entityType: 'TicketTask',
			entityId: taskId,
			before: {
				status: existingTask.status,
				spentMinutes: existingTask.spentMinutes,
				assigneeId: existingTask.assigneeId
			},
			after: {
				ticketId,
				status: updatedTask.status,
				spentMinutes: updatedTask.spentMinutes,
				assigneeId: updatedTask.assigneeId
			},
			ip: ip ?? null
		});

		return updatedTask;
	}, DEFAULT_TX_OPTIONS);

	return { task };
}

export async function createTicketFollowup(
	actor: PolicyUser | null | undefined,
	ticketId: string,
	input: z.infer<typeof createTicketFollowupSchema>,
	ip?: string
) {
	if (!actor || actor.isActive === false) {
		throw new AppError('UNAUTHENTICATED', 'Sesi login tidak valid.');
	}

	const precheckTicket = await prisma.supportTicket.findUnique({
		where: { id: ticketId },
		select: { id: true, requesterId: true, status: true }
	});
	if (!precheckTicket) {
		throw new AppError('NOT_FOUND', 'Tiket helpdesk tidak ditemukan.');
	}

	assertCan(actor, 'helpdesk:read', { requesterId: precheckTicket.requesterId });

	const isStaff = actor.role === 'ADMIN' || actor.role === 'OFFICER';
	const isPrivate = Boolean(input.isPrivate);
	if (isPrivate && !can(actor, 'helpdesk:work')) {
		throw new AppError(
			'FORBIDDEN',
			'Hanya teknisi IT dan Admin yang dapat menulis catatan internal privat.'
		);
	}

	if (precheckTicket.status === 'CLOSED' || precheckTicket.status === 'CANCELLED') {
		throw new AppError(
			'INVALID_STATUS_TRANSITION',
			`Tiket berstatus ${precheckTicket.status} sudah ditutup dan tidak menerima komentar baru.`
		);
	}

	const evidenceId = input.evidenceId?.trim() || null;
	if (evidenceId) {
		const evRow = await prisma.evidence.findUnique({ where: { id: evidenceId } });
		if (!evRow) {
			throw new AppError('EVIDENCE_REQUIRED', 'Foto bukti tindak lanjut tidak ditemukan.');
		}
		validateEvidenceOwnershipAndPurpose({
			evidences: [evRow],
			actor,
			expectedPurpose: 'TICKET',
			actionLabel: 'tindak lanjut tiket helpdesk'
		});
	}

	const actorUser = await prisma.user.findUnique({
		where: { id: actor.id },
		select: { id: true, name: true }
	});
	const authorName = actorUser?.name ?? 'Pengguna';
	const now = new Date();
	const includeSpec = buildSupportTicketInclude(isStaff);

	try {
		const result = await prisma.$transaction(async (tx) => {
			// Kunci L3c (ticket) sebelum L4 (evidence) sesuai urutan L0->L5
			await lockTicket(tx, ticketId);

			const existingTicket = await tx.supportTicket.findUnique({
				where: { id: ticketId }
			});
			if (!existingTicket) {
				throw new AppError('NOT_FOUND', 'Tiket helpdesk tidak ditemukan.');
			}

			if (existingTicket.status === 'CLOSED' || existingTicket.status === 'CANCELLED') {
				throw new AppError(
					'INVALID_STATUS_TRANSITION',
					`Tiket berstatus ${existingTicket.status} sudah ditutup dan tidak menerima komentar baru.`
				);
			}

			if (evidenceId) {
				await validateAndAssertEvidenceUnused(tx, {
					actor,
					evidenceIds: [evidenceId],
					expectedPurpose: 'TICKET',
					actionLabel: 'tindak lanjut tiket helpdesk'
				});
			}

			const createdFollowup = await tx.ticketFollowup.create({
				data: {
					ticketId,
					authorId: actor.id,
					authorName,
					body: input.body.trim(),
					isPrivate,
					evidenceId
				},
				include: {
					author: { select: { id: true, name: true, email: true, role: true } },
					evidence: { include: { location: true } }
				}
			});

			// Balasan publik pertama dari teknisi/Admin otomatis mencatat firstRespondedAt SLA
			const isPublicTechnicianReply =
				isStaff && !isPrivate && actor.id !== existingTicket.requesterId;
			if (isPublicTechnicianReply && existingTicket.firstRespondedAt === null) {
				await tx.supportTicket.update({
					where: { id: ticketId },
					data: {
						firstRespondedAt: now,
						...(existingTicket.status === 'NEW' ? { status: 'IN_PROGRESS' } : {})
					}
				});
			}

			await writeAuditLog(tx, {
				actorId: actor.id,
				action: 'TICKET_FOLLOWUP_ADDED',
				entityType: 'TicketFollowup',
				entityId: createdFollowup.id,
				after: {
					ticketId,
					isPrivate,
					hasEvidence: Boolean(evidenceId)
				},
				ip: ip ?? null
			});

			const freshTicket = await tx.supportTicket.findUniqueOrThrow({
				where: { id: ticketId },
				include: includeSpec
			});

			return {
				followup: {
					...createdFollowup,
					evidenceSignedUrl:
						createdFollowup.evidence && !createdFollowup.evidence.purgedAt
							? createEvidenceSignedUrl(
									createdFollowup.evidence.id,
									createdFollowup.evidence.imageKey
								).url
							: null
				},
				ticket: formatSupportTicketRecord(freshTicket, actor, now)
			};
		}, DEFAULT_TX_OPTIONS);

		return result;
	} catch (err) {
		if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
			throw new AppError(
				'DUPLICATE_OPERATION',
				'Foto bukti tindak lanjut ini sudah pernah dilampirkan dan tidak boleh dipakai ulang.'
			);
		}
		throw err;
	}
}

export async function confirmSupportTicket(
	actor: PolicyUser | null | undefined,
	ticketId: string,
	input: z.infer<typeof confirmSupportTicketSchema>,
	ip?: string
) {
	if (!actor || actor.isActive === false) {
		throw new AppError('UNAUTHENTICATED', 'Sesi login tidak valid.');
	}

	const precheck = await prisma.supportTicket.findUnique({
		where: { id: ticketId },
		select: { id: true, requesterId: true, status: true }
	});
	if (!precheck) {
		throw new AppError('NOT_FOUND', 'Tiket helpdesk tidak ditemukan.');
	}

	assertCan(actor, 'helpdesk:confirm_close', { requesterId: precheck.requesterId });

	if (precheck.status !== 'SOLVED') {
		throw new AppError(
			'INVALID_STATUS_TRANSITION',
			`Hanya tiket berstatus SOLVED yang dapat dikonfirmasi selesai atau dibuka kembali (saat ini: ${precheck.status}).`
		);
	}

	const actorUser = await prisma.user.findUnique({
		where: { id: actor.id },
		select: { id: true, name: true }
	});
	const authorName = actorUser?.name ?? 'Pelapor';
	const isStaff = actor.role === 'ADMIN' || actor.role === 'OFFICER';
	const includeSpec = buildSupportTicketInclude(isStaff);
	const now = new Date();

	const updated = await prisma.$transaction(async (tx) => {
		await lockTicket(tx, ticketId);

		const existing = await tx.supportTicket.findUnique({
			where: { id: ticketId }
		});
		if (!existing) {
			throw new AppError('NOT_FOUND', 'Tiket helpdesk tidak ditemukan.');
		}

		assertCan(actor, 'helpdesk:confirm_close', { requesterId: existing.requesterId });

		if (existing.status !== 'SOLVED') {
			throw new AppError(
				'INVALID_STATUS_TRANSITION',
				`Hanya tiket berstatus SOLVED yang dapat dikonfirmasi selesai atau dibuka kembali (saat ini: ${existing.status}).`
			);
		}

		if (input.action === 'CLOSE') {
			const rating = input.satisfactionRating ?? null;
			const comment = input.satisfactionComment?.trim() || null;

			const closed = await tx.supportTicket.update({
				where: { id: ticketId },
				data: {
					status: 'CLOSED',
					closedAt: now,
					satisfactionRating: rating,
					satisfactionComment: comment,
					followups: {
						create: {
							authorId: actor.id,
							authorName,
							isPrivate: false,
							body: rating
								? `Pelapor mengonfirmasi tiket selesai (Penilaian: ${rating}/5 bintang${comment ? ` — "${comment}"` : ''}).`
								: `Pelapor mengonfirmasi tiket selesai${comment ? ` ("${comment}")` : '.'}`
						}
					}
				},
				include: includeSpec
			});

			await writeAuditLog(tx, {
				actorId: actor.id,
				action: 'SUPPORT_TICKET_CONFIRMED_CLOSED',
				entityType: 'SupportTicket',
				entityId: ticketId,
				before: { status: 'SOLVED' },
				after: {
					status: 'CLOSED',
					closedAt: now.toISOString(),
					satisfactionRating: rating,
					satisfactionComment: comment
				},
				ip: ip ?? null
			});

			return closed;
		}

		// action === 'REOPEN'
		const reasonText = input.reason!.trim();
		const reopened = await tx.supportTicket.update({
			where: { id: ticketId },
			data: {
				status: 'IN_PROGRESS',
				solvedAt: null,
				closedAt: null,
				reopenCount: { increment: 1 },
				followups: {
					create: {
						authorId: actor.id,
						authorName,
						isPrivate: false,
						body: `[DIBUKA KEMBALI OLEH PELAPOR] ${reasonText}`
					}
				}
			},
			include: includeSpec
		});

		await writeAuditLog(tx, {
			actorId: actor.id,
			action: 'SUPPORT_TICKET_REOPENED',
			entityType: 'SupportTicket',
			entityId: ticketId,
			before: { status: 'SOLVED', reopenCount: existing.reopenCount },
			after: {
				status: 'IN_PROGRESS',
				reopenCount: reopened.reopenCount,
				reason: reasonText
			},
			ip: ip ?? null
		});

		return reopened;
	}, DEFAULT_TX_OPTIONS);

	return {
		ticket: formatSupportTicketRecord(updated, actor, now)
	};
}
