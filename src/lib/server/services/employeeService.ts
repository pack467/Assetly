import { guardProfile } from './clearanceGuard';
import { Prisma } from '@prisma/client';
import type { z } from 'zod';
import { prisma } from '$lib/server/db';
import { runInTx, writeAuditLog } from '$lib/server/audit';
import { mapCustodyAssignmentDto, mapEmployeeRecordDto } from '$lib/server/dto';
import { lockUsers } from '$lib/server/locks';
import { assertCan, type PolicyUser } from '$lib/server/policy';
import { createEvidenceSignedUrl } from '$lib/server/storage';
import { AppError } from '$lib/shared/errors';
import { listEmployeesQuerySchema, updateEmployeeProfileSchema } from '$lib/shared/schemas/custody';
import { requireActiveMasters } from './cmdbService';

const EMPLOYEE_SELECT = {
	id: true,
	name: true,
	email: true,
	role: true,
	isActive: true,
	employeeCode: true,
	jobTitle: true,
	departmentId: true,
	department: {
		select: {
			id: true,
			code: true,
			name: true,
			isActive: true
		}
	},
	createdAt: true,
	updatedAt: true,
	_count: {
		select: {
			assignmentsHeld: {
				where: { endedAt: null }
			}
		}
	}
} satisfies Prisma.UserSelect;

export async function listEmployees(actor: PolicyUser | null | undefined, rawQuery: unknown = {}) {
	assertCan(actor, 'employee:read');
	const query = listEmployeesQuerySchema.parse(rawQuery);
	const page = Math.max(1, query.page);
	const pageSize = Math.min(100, Math.max(1, query.pageSize));
	const skip = (page - 1) * pageSize;

	const q = query.search?.trim();
	const andClauses: Prisma.UserWhereInput[] = [];
	if (query.departmentId) {
		andClauses.push({ departmentId: query.departmentId });
	}
	if (query.isActive !== undefined) {
		andClauses.push({ isActive: query.isActive === 'true' });
	}
	if (query.hasProfile === 'true') {
		andClauses.push({
			employeeCode: { not: null },
			jobTitle: { not: null },
			departmentId: { not: null }
		});
	} else if (query.hasProfile === 'false') {
		andClauses.push({
			OR: [{ employeeCode: null }, { jobTitle: null }, { departmentId: null }]
		});
	}
	if (query.hasActiveCustody === 'true') {
		andClauses.push({
			assignmentsHeld: {
				some: { endedAt: null }
			}
		});
	} else if (query.hasActiveCustody === 'false') {
		andClauses.push({
			assignmentsHeld: {
				none: { endedAt: null }
			}
		});
	}
	if (q) {
		andClauses.push({
			OR: [
				{ name: { contains: q, mode: 'insensitive' } },
				{ email: { contains: q, mode: 'insensitive' } },
				{ employeeCode: { contains: q, mode: 'insensitive' } },
				{ jobTitle: { contains: q, mode: 'insensitive' } }
			]
		});
	}

	const where: Prisma.UserWhereInput = andClauses.length > 0 ? { AND: andClauses } : {};

	const [total, rows] = await Promise.all([
		prisma.user.count({ where }),
		prisma.user.findMany({
			where,
			orderBy: [{ name: 'asc' }, { id: 'asc' }],
			skip,
			take: pageSize,
			select: EMPLOYEE_SELECT
		})
	]);

	const items = rows.map((row) =>
		mapEmployeeRecordDto(actor, {
			...row,
			activeCustodyCount: row._count.assignmentsHeld
		})
	);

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

export async function getEmployeeDetail(actor: PolicyUser | null | undefined, employeeId: string) {
	assertCan(actor, 'employee:read');

	const row = await prisma.user.findUnique({
		where: { id: employeeId },
		select: EMPLOYEE_SELECT
	});
	if (!row) {
		throw new AppError('NOT_FOUND', 'Data karyawan tidak ditemukan.');
	}

	const assignments = await prisma.assetAssignment.findMany({
		where: { employeeId },
		orderBy: [{ assignedAt: 'desc' }, { id: 'desc' }],
		take: 50,
		include: {
			asset: {
				select: {
					id: true,
					code: true,
					name: true,
					serialNumber: true,
					status: true,
					version: true,
					categoryId: true,
					homeLocationId: true,
					category: { select: { id: true, name: true } },
					homeLocation: { select: { id: true, name: true } }
				}
			},
			employee: {
				select: {
					id: true,
					name: true,
					email: true,
					role: true,
					isActive: true,
					employeeCode: true,
					jobTitle: true,
					departmentId: true,
					department: { select: { id: true, code: true, name: true, isActive: true } }
				}
			},
			assignedBy: { select: { id: true, name: true, email: true } },
			endedBy: { select: { id: true, name: true, email: true } },
			events: {
				orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
				include: {
					actor: { select: { id: true, name: true, email: true, role: true } },
					location: { select: { id: true, name: true } },
					evidence: { select: { id: true, imageKey: true, purgedAt: true, purgePendingAt: true } },
					damageEvidence: {
						select: { id: true, imageKey: true, purgedAt: true, purgePendingAt: true }
					},
					document: true
				}
			},
			maintenanceTickets: {
				orderBy: [{ openedAt: 'desc' }, { id: 'desc' }],
				select: {
					id: true,
					kind: true,
					status: true,
					handler: true,
					vendorName: true,
					problem: true,
					outcome: true,
					openedAt: true,
					completedAt: true
				}
			}
		}
	});

	const mappedAssignments = assignments.map((asg) => {
		const issueDoc = asg.events.find((e) => e.kind === 'ISSUE')?.document ?? null;
		const returnDoc = asg.events.find((e) => e.kind === 'RETURN')?.document ?? null;
		const enrichedEvents = asg.events.map((ev) => ({
			...ev,
			evidenceSignedUrl:
				ev.evidence && !ev.evidence.purgedAt && !ev.evidence.purgePendingAt
					? createEvidenceSignedUrl(ev.evidence.id, ev.evidence.imageKey).url
					: null,
			damageSignedUrl:
				ev.damageEvidence && !ev.damageEvidence.purgedAt && !ev.damageEvidence.purgePendingAt
					? createEvidenceSignedUrl(ev.damageEvidence.id, ev.damageEvidence.imageKey).url
					: null
		}));
		return mapCustodyAssignmentDto(actor, {
			...asg,
			events: enrichedEvents,
			issueDocument: issueDoc,
			returnDocument: returnDoc
		});
	});

	return {
		employee: mapEmployeeRecordDto(actor, {
			...row,
			activeCustodyCount: row._count.assignmentsHeld
		}),
		assignments: mappedAssignments
	};
}

export async function updateEmployeeProfile(
	actor: PolicyUser | null | undefined,
	employeeId: string,
	rawBody: unknown,
	ip?: string
) {
	assertCan(actor, 'employee:manage');
	const input: z.infer<typeof updateEmployeeProfileSchema> =
		updateEmployeeProfileSchema.parse(rawBody);

	try {
		const updated = await runInTx(undefined, async (tx) => {
			// L2: Kunci aktor dan karyawan dalam urutan kanonis UUID ASC sebelum mengambil lock L3 (master)
			await lockUsers(tx, [actor.id, employeeId]);

			const freshActor = await tx.user.findUnique({
				where: { id: actor.id },
				select: { id: true, role: true, isActive: true }
			});
			assertCan(freshActor, 'employee:manage');

			const existing = await tx.user.findUnique({
				where: { id: employeeId },
				select: EMPLOYEE_SELECT
			});
			if (!existing) {
				throw new AppError('NOT_FOUND', 'Data karyawan tidak ditemukan.');
			}

			await guardProfile(tx, existing, input);
			if (input.expectedUpdatedAt) {
				const expectedMs = new Date(input.expectedUpdatedAt).getTime();
				if (existing.updatedAt.getTime() !== expectedMs) {
					throw new AppError(
						'DUPLICATE_OPERATION',
						'Profil karyawan telah berubah oleh pengguna lain. Muat ulang halaman dan coba lagi.',
						{
							expectedUpdatedAt: input.expectedUpdatedAt,
							actualUpdatedAt: existing.updatedAt.toISOString()
						},
						409
					);
				}
			}

			if (input.departmentId !== undefined && input.departmentId !== existing.departmentId) {
				await requireActiveMasters(tx, input.departmentId);
			}

			if (input.employeeCode !== undefined && input.employeeCode !== null) {
				const duplicateNik = await tx.user.findFirst({
					where: {
						id: { not: employeeId },
						employeeCode: { equals: input.employeeCode, mode: 'insensitive' }
					},
					select: { id: true }
				});
				if (duplicateNik) {
					throw new AppError(
						'DUPLICATE_OPERATION',
						'NIK / kode karyawan tersebut sudah terdaftar pada pengguna lain.',
						{ field: 'employeeCode' },
						409
					);
				}
			}

			// Bila karyawan memegang custody aktif, jangan izinkan menghapus kelengkapan profil wajib (employeeCode / jobTitle / departmentId)
			if (existing._count.assignmentsHeld > 0) {
				const nextCode =
					input.employeeCode !== undefined ? input.employeeCode : existing.employeeCode;
				const nextTitle = input.jobTitle !== undefined ? input.jobTitle : existing.jobTitle;
				const nextDept =
					input.departmentId !== undefined ? input.departmentId : existing.departmentId;
				if (!nextCode || !nextTitle || !nextDept) {
					throw new AppError(
						'INVALID_STATUS_TRANSITION',
						'NIK, jabatan, dan departemen tidak boleh dikosongkan selama karyawan masih memegang aset custody aktif.',
						{ activeCustodyCount: existing._count.assignmentsHeld },
						409
					);
				}
			}

			const changedFields: string[] = [];
			if (input.employeeCode !== undefined && input.employeeCode !== existing.employeeCode) {
				changedFields.push('employeeCode');
			}
			if (input.jobTitle !== undefined && input.jobTitle !== existing.jobTitle) {
				changedFields.push('jobTitle');
			}
			if (input.departmentId !== undefined && input.departmentId !== existing.departmentId) {
				changedFields.push('departmentId');
			}

			const saved = await tx.user.update({
				where: { id: employeeId },
				data: {
					...(input.employeeCode !== undefined ? { employeeCode: input.employeeCode } : {}),
					...(input.jobTitle !== undefined ? { jobTitle: input.jobTitle } : {}),
					...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {})
				},
				select: EMPLOYEE_SELECT
			});

			// §4.2: Audit menggunakan ID dan nama field yang berubah untuk PII
			await writeAuditLog(tx, {
				actorId: actor.id,
				action: 'EMPLOYEE_PROFILE_UPDATED',
				entityType: 'User',
				entityId: saved.id,
				before: {
					departmentId: existing.departmentId,
					hasEmployeeCode: Boolean(existing.employeeCode),
					hasJobTitle: Boolean(existing.jobTitle)
				},
				after: {
					departmentId: saved.departmentId,
					hasEmployeeCode: Boolean(saved.employeeCode),
					hasJobTitle: Boolean(saved.jobTitle),
					changedFields
				},
				ip: ip ?? null
			});

			return saved;
		});

		return {
			employee: mapEmployeeRecordDto(actor, {
				...updated,
				activeCustodyCount: updated._count.assignmentsHeld
			})
		};
	} catch (err) {
		if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
			throw new AppError(
				'DUPLICATE_OPERATION',
				'NIK / kode karyawan tersebut sudah terdaftar pada pengguna lain.',
				{ field: 'employeeCode' },
				409
			);
		}
		throw err;
	}
}
