import { prisma } from '$lib/server/db';
import { assertCan, type PolicyUser } from '$lib/server/policy';

export async function listAuditLogs(
	actor: PolicyUser | null | undefined,
	params: {
		page?: number;
		pageSize?: number;
		entityType?: string;
		entityId?: string;
		actorId?: string;
		action?: string;
		from?: string;
		to?: string;
	} = {}
) {
	assertCan(actor, 'audit:read');

	const page = Math.max(1, params.page ?? 1);
	const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 20));
	const skip = (page - 1) * pageSize;

	const createdAtFilter: { gte?: Date; lte?: Date; lt?: Date } = {};
	if (params.from) {
		const trimmedFrom = params.from.trim();
		const d = /^\d{4}-\d{2}-\d{2}$/.test(trimmedFrom)
			? new Date(`${trimmedFrom}T00:00:00.000Z`)
			: new Date(trimmedFrom);
		if (!isNaN(d.getTime())) createdAtFilter.gte = d;
	}
	if (params.to) {
		const trimmedTo = params.to.trim();
		if (/^\d{4}-\d{2}-\d{2}$/.test(trimmedTo)) {
			// R-05: Filter tanggal-saja (YYYY-MM-DD) dibuat inklusif sepanjang hari tersebut dengan memakai < awal hari berikutnya
			const dStart = new Date(`${trimmedTo}T00:00:00.000Z`);
			if (!isNaN(dStart.getTime())) {
				createdAtFilter.lt = new Date(dStart.getTime() + 86_400_000);
			}
		} else {
			const d = new Date(trimmedTo);
			if (!isNaN(d.getTime())) createdAtFilter.lte = d;
		}
	}

	const where = {
		...(params.entityType ? { entityType: params.entityType } : {}),
		...(params.entityId ? { entityId: params.entityId } : {}),
		...(params.actorId ? { actorId: params.actorId } : {}),
		...(params.action
			? { action: { contains: params.action.trim(), mode: 'insensitive' as const } }
			: {}),
		...(Object.keys(createdAtFilter).length > 0 ? { createdAt: createdAtFilter } : {})
	};

	const [total, items] = await Promise.all([
		prisma.auditLog.count({ where }),
		prisma.auditLog.findMany({
			where,
			orderBy: { createdAt: 'desc' },
			skip,
			take: pageSize,
			include: {
				actor: {
					select: {
						id: true,
						name: true,
						email: true,
						role: true
					}
				}
			}
		})
	]);

	return {
		items,
		pagination: {
			page,
			pageSize,
			total,
			totalPages: Math.max(1, Math.ceil(total / pageSize))
		}
	};
}
