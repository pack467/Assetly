import type { Prisma } from '@prisma/client';
import type { z } from 'zod';
import { DEFAULT_TX_OPTIONS, writeAuditLog } from '$lib/server/audit';
import { prisma } from '$lib/server/db';
import { assertCan, type PolicyUser } from '$lib/server/policy';
import { AppError } from '$lib/shared/errors';
import type {
	createOutageSchema,
	listOutagesQuerySchema,
	updateOutageSchema
} from '$lib/shared/schemas/helpdesk';

const OUTAGE_INCLUDE = {
	createdBy: { select: { id: true, name: true, email: true, role: true } },
	resolvedBy: { select: { id: true, name: true, email: true, role: true } }
} satisfies Prisma.OutageAnnouncementInclude;

function parseDateField(raw: string | null | undefined, label: string): Date | null {
	if (!raw) return null;
	const parsed = new Date(raw);
	if (Number.isNaN(parsed.getTime())) {
		throw new AppError('VALIDATION_ERROR', `${label} tidak valid.`);
	}
	return parsed;
}

export function computeDowntimeMinutes(startedAt: Date, resolvedAt: Date): number {
	const diffMs = resolvedAt.getTime() - startedAt.getTime();
	if (diffMs < 0) {
		throw new AppError(
			'VALIDATION_ERROR',
			'Waktu pulih (resolvedAt) tidak boleh mendahului waktu mulai gangguan (startedAt).',
			{ field: 'resolvedAt' }
		);
	}
	return Math.round(diffMs / 60_000);
}

export async function listActiveOutageBanners() {
	const items = await prisma.outageAnnouncement.findMany({
		where: {
			status: 'ACTIVE',
			showBanner: true
		},
		orderBy: [{ startedAt: 'desc' }],
		select: {
			id: true,
			title: true,
			message: true,
			serviceName: true,
			vendorName: true,
			severity: true,
			status: true,
			startedAt: true,
			estimatedUpAt: true
		}
	});

	return { items };
}

export async function listOutages(
	actor: PolicyUser | null | undefined,
	query: z.infer<typeof listOutagesQuerySchema>
) {
	assertCan(actor, 'outage:read');

	const page = query.page ?? 1;
	const pageSize = query.pageSize ?? 20;
	const skip = (page - 1) * pageSize;

	const where: Prisma.OutageAnnouncementWhereInput = {
		...(query.status ? { status: query.status } : {}),
		...(query.severity ? { severity: query.severity } : {}),
		...(query.search
			? {
					OR: [
						{ title: { contains: query.search, mode: 'insensitive' } },
						{ serviceName: { contains: query.search, mode: 'insensitive' } },
						{ vendorName: { contains: query.search, mode: 'insensitive' } },
						{ message: { contains: query.search, mode: 'insensitive' } }
					]
				}
			: {})
	};

	const [total, items, aggResolved, activeCount] = await Promise.all([
		prisma.outageAnnouncement.count({ where }),
		prisma.outageAnnouncement.findMany({
			where,
			orderBy: [{ status: 'asc' }, { startedAt: 'desc' }],
			skip,
			take: pageSize,
			include: OUTAGE_INCLUDE
		}),
		prisma.outageAnnouncement.aggregate({
			where: { ...where, status: 'RESOLVED' },
			_sum: { downtimeMinutes: true },
			_count: { _all: true }
		}),
		prisma.outageAnnouncement.count({
			where: { status: 'ACTIVE' }
		})
	]);

	return {
		items,
		summary: {
			activeCount,
			resolvedCount: aggResolved._count._all,
			totalDowntimeMinutes: aggResolved._sum.downtimeMinutes ?? 0
		},
		pagination: {
			page,
			pageSize,
			total,
			totalPages: Math.max(1, Math.ceil(total / pageSize))
		}
	};
}

export async function createOutage(
	actor: PolicyUser | null | undefined,
	input: z.infer<typeof createOutageSchema>,
	ip?: string
) {
	assertCan(actor, 'outage:manage');
	const adminActor = actor;

	const startedAt = parseDateField(input.startedAt, 'Waktu mulai gangguan') ?? new Date();
	const estimatedUpAt = parseDateField(input.estimatedUpAt, 'Perkiraan waktu pulih');

	const outage = await prisma.$transaction(async (tx) => {
		const created = await tx.outageAnnouncement.create({
			data: {
				title: input.title.trim(),
				message: input.message.trim(),
				serviceName: input.serviceName.trim(),
				vendorName: input.vendorName?.trim() || null,
				severity: input.severity ?? 'MAJOR_OUTAGE',
				status: 'ACTIVE',
				showBanner: input.showBanner ?? true,
				startedAt,
				estimatedUpAt,
				rootCauseNote: input.rootCauseNote?.trim() || null,
				createdById: adminActor.id
			},
			include: OUTAGE_INCLUDE
		});

		await writeAuditLog(tx, {
			actorId: adminActor.id,
			action: 'OUTAGE_ANNOUNCEMENT_CREATED',
			entityType: 'OutageAnnouncement',
			entityId: created.id,
			after: {
				title: created.title,
				serviceName: created.serviceName,
				vendorName: created.vendorName,
				severity: created.severity,
				status: created.status,
				showBanner: created.showBanner,
				startedAt: created.startedAt.toISOString(),
				estimatedUpAt: created.estimatedUpAt?.toISOString() ?? null
			},
			ip: ip ?? null
		});

		return created;
	}, DEFAULT_TX_OPTIONS);

	return { outage };
}

export async function updateOutage(
	actor: PolicyUser | null | undefined,
	id: string,
	input: z.infer<typeof updateOutageSchema>,
	ip?: string
) {
	assertCan(actor, 'outage:manage');
	const adminActor = actor;

	const existing = await prisma.outageAnnouncement.findUnique({
		where: { id }
	});
	if (!existing) {
		throw new AppError('NOT_FOUND', 'Pengumuman gangguan tidak ditemukan.');
	}

	const nextStartedAt =
		input.startedAt !== undefined
			? (parseDateField(input.startedAt, 'Waktu mulai gangguan') ?? existing.startedAt)
			: existing.startedAt;

	const nextEstimatedUpAt =
		input.estimatedUpAt !== undefined
			? parseDateField(input.estimatedUpAt, 'Perkiraan waktu pulih')
			: existing.estimatedUpAt;

	const nextStatus = input.status ?? existing.status;

	let nextResolvedAt = existing.resolvedAt;
	let nextResolvedById = existing.resolvedById;
	let nextDowntimeMinutes = existing.downtimeMinutes;
	let nextShowBanner = input.showBanner ?? existing.showBanner;

	if (nextStatus === 'RESOLVED') {
		nextResolvedAt =
			input.resolvedAt !== undefined
				? (parseDateField(input.resolvedAt, 'Waktu pulih gangguan') ?? new Date())
				: (existing.resolvedAt ?? new Date());
		nextDowntimeMinutes = computeDowntimeMinutes(nextStartedAt, nextResolvedAt);
		nextResolvedById = existing.resolvedById ?? adminActor.id;
		if (input.showBanner === undefined) {
			nextShowBanner = false;
		}
	} else {
		// Status ACTIVE (termasuk bila dibuka kembali dari RESOLVED)
		nextResolvedAt = null;
		nextResolvedById = null;
		nextDowntimeMinutes = null;
	}

	const justResolved = existing.status !== 'RESOLVED' && nextStatus === 'RESOLVED';

	const outage = await prisma.$transaction(async (tx) => {
		const updated = await tx.outageAnnouncement.update({
			where: { id },
			data: {
				...(input.title !== undefined ? { title: input.title.trim() } : {}),
				...(input.message !== undefined ? { message: input.message.trim() } : {}),
				...(input.serviceName !== undefined ? { serviceName: input.serviceName.trim() } : {}),
				...(input.vendorName !== undefined ? { vendorName: input.vendorName?.trim() || null } : {}),
				...(input.severity !== undefined ? { severity: input.severity } : {}),
				status: nextStatus,
				showBanner: nextShowBanner,
				startedAt: nextStartedAt,
				estimatedUpAt: nextEstimatedUpAt,
				resolvedAt: nextResolvedAt,
				resolvedById: nextResolvedById,
				downtimeMinutes: nextDowntimeMinutes,
				...(input.rootCauseNote !== undefined
					? { rootCauseNote: input.rootCauseNote?.trim() || null }
					: {})
			},
			include: OUTAGE_INCLUDE
		});

		await writeAuditLog(tx, {
			actorId: adminActor.id,
			action: justResolved ? 'OUTAGE_ANNOUNCEMENT_RESOLVED' : 'OUTAGE_ANNOUNCEMENT_UPDATED',
			entityType: 'OutageAnnouncement',
			entityId: updated.id,
			before: {
				status: existing.status,
				showBanner: existing.showBanner,
				severity: existing.severity,
				startedAt: existing.startedAt.toISOString(),
				resolvedAt: existing.resolvedAt?.toISOString() ?? null,
				downtimeMinutes: existing.downtimeMinutes
			},
			after: {
				status: updated.status,
				showBanner: updated.showBanner,
				severity: updated.severity,
				startedAt: updated.startedAt.toISOString(),
				resolvedAt: updated.resolvedAt?.toISOString() ?? null,
				downtimeMinutes: updated.downtimeMinutes
			},
			ip: ip ?? null
		});

		return updated;
	}, DEFAULT_TX_OPTIONS);

	return { outage };
}
