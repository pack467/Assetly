import { Prisma } from '@prisma/client';
import type { z } from 'zod';
import { DEFAULT_TX_OPTIONS, writeAuditLog } from '$lib/server/audit';
import { prisma } from '$lib/server/db';
import { assertCan, type PolicyUser } from '$lib/server/policy';
import { AppError } from '$lib/shared/errors';
import type {
	createTicketCategorySchema,
	listTicketCategoriesQuerySchema,
	updateTicketCategorySchema
} from '$lib/shared/schemas/helpdesk';

export async function listTicketCategories(
	actor: PolicyUser | null | undefined,
	query: z.infer<typeof listTicketCategoriesQuerySchema> = {}
) {
	assertCan(actor, 'asset:read');

	const onlyActive =
		query.onlyActive === 'true' || actor.role !== 'ADMIN' ? query.onlyActive === 'true' : false;

	const items = await prisma.ticketCategory.findMany({
		where: onlyActive ? { isActive: true } : {},
		orderBy: [{ isActive: 'desc' }, { name: 'asc' }]
	});

	return { items };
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
