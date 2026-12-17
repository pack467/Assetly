import { assertNoOpenClearance } from './clearanceGuard';
import { createHash } from 'node:crypto';
import { env } from '$env/dynamic/private';
import { Prisma } from '@prisma/client';
import type { z } from 'zod';
import { prisma } from '$lib/server/db';
import { runInTx, writeAuditLog, type DbTx } from '$lib/server/audit';
import { mapCustodyAssignmentDto } from '$lib/server/dto';
import {
	lockCustodies,
	lockMasters,
	lockTicket,
	lockUsers,
	trackAssetRowLockInTest
} from '$lib/server/locks';
import { parseBastSnapshot, renderBastPdf, type BastSnapshotV1 } from '$lib/server/pdf/bast';
import { assertCan, type PolicyUser } from '$lib/server/policy';
import { createEvidenceSignedUrl, readPrivateEvidenceFile } from '$lib/server/storage';
import { AppError } from '$lib/shared/errors';
import {
	declareCustodyLostSchema,
	handoffCustodyServiceOutSchema,
	issueAssetAssignmentSchema,
	listAssetAssignmentsQuerySchema,
	returnAssetAssignmentSchema
} from '$lib/shared/schemas/custody';
import { validateMultiPurposeEvidencesUnused } from './evidenceService';
import { computeOperation2CHash, lockAndCheckOperation2C, recordOperation2C } from './operation2c';

export interface FrozenCustodyAccessory {
	name: string;
	requiredQty: number;
	deliveredQty: number;
	returnedQty: number | null;
	condition: 'NORMAL' | 'DAMAGED';
}

const CUSTODY_ASSIGNMENT_INCLUDE = {
	asset: {
		select: {
			id: true,
			code: true,
			name: true,
			serialNumber: true,
			licenseSeats: {
				where: { releasedAt: null },
				select: { contract: { select: { id: true, code: true, name: true } } }
			},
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
		orderBy: [{ occurredAt: 'asc' as const }, { id: 'asc' as const }],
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
		orderBy: [{ openedAt: 'desc' as const }, { id: 'desc' as const }],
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
} satisfies Prisma.AssetAssignmentInclude;

type LoadedAssignment = Prisma.AssetAssignmentGetPayload<{
	include: typeof CUSTODY_ASSIGNMENT_INCLUDE;
}>;

class RetryLockOrderError extends Error {
	constructor() {
		super('RETRY_LOCK_ORDER');
	}
}

async function runWithBoundedLockRetry<T>(fn: () => Promise<T>): Promise<T> {
	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			return await fn();
		} catch (err) {
			if (err instanceof RetryLockOrderError && attempt === 0) {
				continue;
			}
			if (err instanceof RetryLockOrderError) {
				throw new AppError(
					'DUPLICATE_OPERATION',
					'Data acuan berubah secara bersamaan. Silakan muat ulang dan coba lagi.',
					undefined,
					409
				);
			}
			throw err;
		}
	}
	throw new AppError('DUPLICATE_OPERATION', 'Konflik perubahan bersamaan.', undefined, 409);
}

function getCompanyName(): string {
	return (
		process.env.COMPANY_NAME?.trim() || env.COMPANY_NAME?.trim() || 'IT Asset Management (ITAM)'
	);
}

function getWibYear(at: Date): string {
	return new Intl.DateTimeFormat('en', {
		year: 'numeric',
		timeZone: 'Asia/Jakarta'
	}).format(at);
}

function formatLoadedAssignmentDto(actor: PolicyUser, asg: LoadedAssignment) {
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

	return Object.assign(
		mapCustodyAssignmentDto(actor, {
			...asg,
			events: enrichedEvents,
			issueDocument: issueDoc,
			returnDocument: returnDoc
		}),
		{ activeLicenseSeats: asg.asset.licenseSeats.map((s) => s.contract) }
	);
}

async function loadAssignmentOrThrow(db: DbTx, id: string): Promise<LoadedAssignment> {
	const found = await db.assetAssignment.findUnique({
		where: { id },
		include: CUSTODY_ASSIGNMENT_INCLUDE
	});
	if (!found) {
		throw new AppError('NOT_FOUND', 'Data alokasi custody tidak ditemukan.');
	}
	return found;
}

export function extractFrozenIssueAccessories(raw: Prisma.JsonValue): FrozenCustodyAccessory[] {
	if (!Array.isArray(raw)) return [];
	const out: FrozenCustodyAccessory[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== 'object') continue;
		const rec = entry as Record<string, unknown>;
		if (typeof rec.name !== 'string') continue;
		out.push({
			name: rec.name,
			requiredQty: typeof rec.requiredQty === 'number' ? rec.requiredQty : 1,
			deliveredQty: typeof rec.deliveredQty === 'number' ? rec.deliveredQty : 1,
			returnedQty: typeof rec.returnedQty === 'number' ? rec.returnedQty : null,
			condition: rec.condition === 'DAMAGED' ? 'DAMAGED' : 'NORMAL'
		});
	}
	return out;
}

export async function listAssetAssignments(
	actor: PolicyUser | null | undefined,
	rawQuery: unknown = {}
) {
	assertCan(actor, 'custody:read');
	const query = listAssetAssignmentsQuerySchema.parse(rawQuery);
	const page = Math.max(1, query.page);
	const pageSize = Math.min(100, Math.max(1, query.pageSize));
	const skip = (page - 1) * pageSize;

	const q = query.search?.trim();
	const where: Prisma.AssetAssignmentWhereInput = {
		...(query.employeeId ? { employeeId: query.employeeId } : {}),
		...(query.assetId ? { assetId: query.assetId } : {}),
		...(query.state ? { state: query.state } : {}),
		...(query.openOnly === 'true'
			? { endedAt: null }
			: query.openOnly === 'false'
				? { endedAt: { not: null } }
				: {}),
		...(q
			? {
					OR: [
						{ asset: { code: { contains: q, mode: 'insensitive' } } },
						{ asset: { name: { contains: q, mode: 'insensitive' } } },
						{ asset: { serialNumber: { contains: q, mode: 'insensitive' } } },
						{ employee: { name: { contains: q, mode: 'insensitive' } } },
						{ employee: { employeeCode: { contains: q, mode: 'insensitive' } } }
					]
				}
			: {})
	};

	const [total, rows] = await Promise.all([
		prisma.assetAssignment.count({ where }),
		prisma.assetAssignment.findMany({
			where,
			orderBy: [{ assignedAt: 'desc' }, { id: 'desc' }],
			skip,
			take: pageSize,
			include: CUSTODY_ASSIGNMENT_INCLUDE
		})
	]);

	return {
		items: rows.map((row) => formatLoadedAssignmentDto(actor, row)),
		pagination: {
			page,
			pageSize,
			total,
			totalPages: Math.max(1, Math.ceil(total / pageSize))
		}
	};
}

export async function getAssetAssignmentDetail(
	actor: PolicyUser | null | undefined,
	assignmentId: string
) {
	assertCan(actor, 'custody:read');
	const loaded = await loadAssignmentOrThrow(prisma, assignmentId);
	return {
		assignment: formatLoadedAssignmentDto(actor, loaded)
	};
}

export async function issueAssetAssignment(
	actor: PolicyUser | null | undefined,
	rawBody: unknown,
	ip?: string
) {
	assertCan(actor, 'custody:issue');
	const input: z.infer<typeof issueAssetAssignmentSchema> =
		issueAssetAssignmentSchema.parse(rawBody);
	const requestHash = computeOperation2CHash({
		action: 'CUSTODY_ISSUE',
		routeKey: 'POST:/api/v1/asset-assignments',
		payload: input
	});

	return runWithBoundedLockRetry(async () => {
		const preEmployee = await prisma.user.findUnique({
			where: { id: input.employeeId },
			select: { id: true, departmentId: true }
		});

		return runInTx(undefined, async (tx) => {
			// L0 -> L2
			const { freshActor, replay } = await lockAndCheckOperation2C(tx, {
				clientOpId: input.clientOpId,
				actorId: actor.id,
				allL2UserIds: [input.employeeId],
				opAction: 'CUSTODY_ISSUE',
				requestHash,
				requiredPolicyActions: [{ action: 'custody:issue' }]
			});

			if (replay) {
				const existingAsg = await loadAssignmentOrThrow(tx, replay.resultId);
				return {
					assignment: formatLoadedAssignmentDto(freshActor, existingAsg),
					idempotentReplay: true
				};
			}

			await assertNoOpenClearance(tx, input.employeeId);
			if (!preEmployee) {
				throw new AppError('NOT_FOUND', 'Karyawan tujuan tidak ditemukan.', {
					field: 'employeeId'
				});
			}

			// Baca ulang profil karyawan di bawah kunci L2
			const [employee, officerRow] = await Promise.all([
				tx.user.findUnique({
					where: { id: input.employeeId },
					select: {
						id: true,
						name: true,
						email: true,
						isActive: true,
						employeeCode: true,
						jobTitle: true,
						departmentId: true
					}
				}),
				tx.user.findUniqueOrThrow({
					where: { id: freshActor.id },
					select: { id: true, name: true }
				})
			]);

			if (!employee) {
				throw new AppError('NOT_FOUND', 'Karyawan tujuan tidak ditemukan.', {
					field: 'employeeId'
				});
			}
			if (!employee.isActive) {
				throw new AppError(
					'INVALID_STATUS_TRANSITION',
					'Akun karyawan sedang tidak aktif dan tidak dapat menerima alokasi tetap.',
					{ field: 'employeeId' },
					409
				);
			}
			if (!employee.employeeCode?.trim() || !employee.jobTitle?.trim() || !employee.departmentId) {
				throw new AppError(
					'VALIDATION_ERROR',
					'Profil karyawan belum lengkap. Lengkapi NIK perusahaan, jabatan, dan departemen aktif sebelum menyerahkan aset tetap (K2).',
					{
						missingFields: [
							...(!employee.employeeCode?.trim() ? ['employeeCode'] : []),
							...(!employee.jobTitle?.trim() ? ['jobTitle'] : []),
							...(!employee.departmentId ? ['departmentId'] : [])
						]
					},
					422
				);
			}

			if (preEmployee.departmentId !== employee.departmentId) {
				throw new RetryLockOrderError();
			}

			// L3: master(33) -> custody(37)
			await lockMasters(tx, ['department:' + employee.departmentId]);
			const department = await tx.department.findUnique({
				where: { id: employee.departmentId },
				select: { id: true, code: true, name: true, isActive: true }
			});
			if (!department || !department.isActive) {
				throw new AppError(
					'VALIDATION_ERROR',
					'Departemen karyawan tidak ditemukan atau sedang nonaktif.',
					{ field: 'departmentId' },
					422
				);
			}

			await lockCustodies(tx, [input.assetId]);

			// L4: Kunci & validasi foto bukti CUSTODY_ISSUE
			await validateMultiPurposeEvidencesUnused(tx, {
				actor: freshActor,
				entries: [
					{
						evidenceId: input.evidenceId,
						expectedPurpose: 'CUSTODY_ISSUE',
						actionLabel: 'penyerahan aset custody'
					}
				]
			});
			const issueEvidence = await tx.evidence.findUniqueOrThrow({
				where: { id: input.evidenceId },
				include: { location: { select: { id: true, name: true, isActive: true } } }
			});
			if (!issueEvidence.contentSha256) {
				throw new AppError(
					'VALIDATION_ERROR',
					'Foto bukti penyerahan wajib memiliki hash integritas SHA-256.'
				);
			}

			// L5: Kunci baris Asset terakhir
			trackAssetRowLockInTest(tx, input.assetId);
			await tx.$queryRaw`SELECT id FROM "Asset" WHERE id = ${input.assetId} FOR UPDATE`;

			const asset = await tx.asset.findUnique({
				where: { id: input.assetId },
				select: {
					id: true,
					code: true,
					name: true,
					serialNumber: true,
					status: true,
					version: true,
					homeLocationId: true,
					cpu: true,
					ramGb: true,
					ramType: true,
					storageGb: true,
					storageType: true,
					os: true,
					osEdition: true,
					hostname: true,
					category: { select: { id: true, name: true } },
					homeLocation: { select: { id: true, name: true, isActive: true } },
					accessories: { orderBy: [{ name: 'asc' }, { id: 'asc' }] }
				}
			});
			if (!asset) {
				throw new AppError('NOT_FOUND', 'Barang tidak ditemukan.');
			}

			if (asset.status !== 'AVAILABLE') {
				throw new AppError(
					'ASSET_NOT_AVAILABLE',
					`Barang ${asset.code} sedang tidak tersedia untuk dialokasikan tetap (status: ${asset.status}).`,
					{ assetId: asset.id, code: asset.code, status: asset.status },
					409
				);
			}
			if (asset.version !== input.assetVersion) {
				throw new AppError(
					'DUPLICATE_OPERATION',
					'Versi barang telah berubah. Muat ulang data barang sebelum menyerahkan.',
					{ expectedVersion: asset.version, receivedVersion: input.assetVersion },
					409
				);
			}

			const [openLoanCount, openCustodyCount, activeMaintCount] = await Promise.all([
				tx.loanItem.count({ where: { assetId: asset.id, returnedAt: null } }),
				tx.assetAssignment.count({ where: { assetId: asset.id, endedAt: null } }),
				tx.maintenanceTicket.count({ where: { assetId: asset.id, status: 'IN_PROGRESS' } })
			]);
			if (openLoanCount > 0 || openCustodyCount > 0 || activeMaintCount > 0) {
				throw new AppError(
					'ASSET_NOT_AVAILABLE',
					`Barang ${asset.code} sedang terikat pada peminjaman, custody, atau perbaikan aktif.`,
					{ assetId: asset.id, code: asset.code },
					409
				);
			}

			// Validasi lokasi acara serah
			let resolvedLocationId: string | null = null;
			let resolvedLocationName = 'Kantor / Lokasi Tercatat Sistem';
			if (input.locationId) {
				const loc = await tx.location.findUnique({
					where: { id: input.locationId },
					select: { id: true, name: true, isActive: true }
				});
				if (!loc || !loc.isActive) {
					throw new AppError('VALIDATION_ERROR', 'Lokasi resmi tidak ditemukan atau nonaktif.', {
						field: 'locationId'
					});
				}
				resolvedLocationId = loc.id;
				resolvedLocationName = loc.name;
			} else if (issueEvidence.location && issueEvidence.location.isActive) {
				resolvedLocationId = issueEvidence.location.id;
				resolvedLocationName = issueEvidence.location.name;
			} else if (asset.homeLocation && asset.homeLocation.isActive) {
				resolvedLocationId = asset.homeLocation.id;
				resolvedLocationName = asset.homeLocation.name;
			}

			// Bekukan snapshot AccessoryTemplate saat ISSUE (§4.1)
			const providedAccMap = new Map<
				string,
				{ deliveredQty: number; condition: 'NORMAL' | 'DAMAGED' }
			>();
			for (const item of input.accessories ?? []) {
				const key = item.name.trim().toLowerCase();
				if (providedAccMap.has(key)) {
					throw new AppError(
						'VALIDATION_ERROR',
						`Kelengkapan "${item.name}" dikirim lebih dari sekali.`
					);
				}
				if (item.condition !== 'NORMAL') {
					throw new AppError(
						'VALIDATION_ERROR',
						'Kondisi kelengkapan pada penyerahan awal wajib NORMAL.'
					);
				}
				providedAccMap.set(key, {
					deliveredQty: item.deliveredQty,
					condition: 'NORMAL'
				});
			}

			const templateKeySet = new Set(asset.accessories.map((t) => t.name.trim().toLowerCase()));
			for (const providedKey of providedAccMap.keys()) {
				if (!templateKeySet.has(providedKey)) {
					throw new AppError(
						'VALIDATION_ERROR',
						'Terdapat item kelengkapan yang tidak terdaftar pada master kelengkapan barang.'
					);
				}
			}

			const frozenAccessories: FrozenCustodyAccessory[] = asset.accessories.map((tpl) => {
				const override = providedAccMap.get(tpl.name.trim().toLowerCase());
				const deliveredQty = override ? override.deliveredQty : tpl.quantity;
				if (deliveredQty > tpl.quantity) {
					throw new AppError(
						'VALIDATION_ERROR',
						`Jumlah diserahkan untuk "${tpl.name}" (${deliveredQty}) melebihi standar (${tpl.quantity}).`
					);
				}
				return {
					name: tpl.name,
					requiredQty: tpl.quantity,
					deliveredQty,
					returnedQty: null,
					condition: 'NORMAL'
				};
			});

			const now = new Date();
			const claimedAsset = await tx.asset.updateMany({
				where: {
					id: asset.id,
					status: 'AVAILABLE',
					version: input.assetVersion
				},
				data: {
					status: 'ASSIGNED',
					version: { increment: 1 }
				}
			});
			if (claimedAsset.count !== 1) {
				throw new AppError(
					'ASSET_NOT_AVAILABLE',
					'Status atau versi barang berubah secara bersamaan.',
					{ assetId: asset.id },
					409
				);
			}

			const assignment = await tx.assetAssignment.create({
				data: {
					assetId: asset.id,
					employeeId: employee.id,
					assignedById: freshActor.id,
					assignedAt: now,
					state: 'WITH_EMPLOYEE'
				}
			});

			const issueEvent = await tx.custodyEvent.create({
				data: {
					assignmentId: assignment.id,
					kind: 'ISSUE',
					actorId: freshActor.id,
					occurredAt: now,
					locationId: resolvedLocationId,
					condition: 'NORMAL',
					note: input.note?.trim() || null,
					accessories: frozenAccessories as unknown as Prisma.InputJsonValue,
					evidenceId: issueEvidence.id
				}
			});

			const [seq] = await tx.$queryRaw<{ n: bigint }[]>`SELECT nextval('bast_issue_seq') AS n`;
			const documentNo = `BAST-S-${getWibYear(now)}-${String(seq.n).padStart(6, '0')}`;

			const snapshot: BastSnapshotV1 = parseBastSnapshot(
				{
					companyName: getCompanyName(),
					documentNo,
					kind: 'ISSUE',
					initialIssueDocumentNo: null,
					issuedAt: now.toISOString(),
					timeZone: 'Asia/Jakarta',
					locationName: resolvedLocationName,
					assignmentId: assignment.id,
					employee: {
						id: employee.id,
						name: employee.name,
						employeeCode: employee.employeeCode.trim(),
						departmentCode: department.code,
						departmentName: department.name,
						jobTitle: employee.jobTitle.trim()
					},
					officer: {
						id: officerRow.id,
						name: officerRow.name
					},
					asset: {
						id: asset.id,
						code: asset.code,
						name: asset.name,
						categoryName: asset.category.name,
						serialNumber: asset.serialNumber,
						cpu: asset.cpu,
						ramGb: asset.ramGb,
						ramType: asset.ramType,
						storageGb: asset.storageGb,
						storageType: asset.storageType,
						os: asset.os,
						osEdition: asset.osEdition,
						hostname: asset.hostname
					},
					condition: 'NORMAL',
					accessories: frozenAccessories,
					note: input.note?.trim() || null,
					decisionRef: null,
					evidence: {
						id: issueEvidence.id,
						contentSha256: issueEvidence.contentSha256,
						takenAtDevice: issueEvidence.takenAtDevice.toISOString(),
						receivedAtServer: issueEvidence.receivedAtServer.toISOString()
					},
					damageEvidence: null
				},
				1
			);

			const bastDoc = await tx.custodyDocument.create({
				data: {
					eventId: issueEvent.id,
					documentNo,
					issuedAt: now,
					issuedById: freshActor.id,
					templateVersion: 1,
					snapshot: snapshot as unknown as Prisma.InputJsonValue
				}
			});

			await recordOperation2C(tx, {
				clientOpId: input.clientOpId,
				actorId: freshActor.id,
				action: 'CUSTODY_ISSUE',
				requestHash,
				resultType: 'AssetAssignment',
				resultId: assignment.id
			});

			await writeAuditLog(tx, {
				actorId: freshActor.id,
				action: 'CUSTODY_ISSUED',
				entityType: 'AssetAssignment',
				entityId: assignment.id,
				after: {
					assetId: asset.id,
					assetCode: asset.code,
					employeeId: employee.id,
					state: 'WITH_EMPLOYEE',
					documentNo,
					evidenceId: issueEvidence.id
				},
				ip: ip ?? null
			});

			await writeAuditLog(tx, {
				actorId: freshActor.id,
				action: 'ASSET_STATUS_CHANGED',
				entityType: 'Asset',
				entityId: asset.id,
				before: { status: 'AVAILABLE', version: asset.version },
				after: {
					status: 'ASSIGNED',
					version: asset.version + 1,
					assignmentId: assignment.id
				},
				ip: ip ?? null
			});

			await writeAuditLog(tx, {
				actorId: freshActor.id,
				action: 'BAST_ISSUED',
				entityType: 'CustodyDocument',
				entityId: bastDoc.id,
				after: {
					assignmentId: assignment.id,
					eventId: issueEvent.id,
					documentNo,
					kind: 'ISSUE'
				},
				ip: ip ?? null
			});

			const full = await loadAssignmentOrThrow(tx, assignment.id);
			return {
				assignment: formatLoadedAssignmentDto(freshActor, full),
				idempotentReplay: false
			};
		});
	});
}

export async function returnAssetAssignment(
	actor: PolicyUser | null | undefined,
	assignmentId: string,
	rawBody: unknown,
	ip?: string
) {
	assertCan(actor, 'custody:return');
	const input: z.infer<typeof returnAssetAssignmentSchema> =
		returnAssetAssignmentSchema.parse(rawBody);

	const damageEvId = input.damageEvidenceId?.trim() || null;
	if (input.condition === 'DAMAGED') {
		if (!input.note || input.note.trim().length < 3) {
			throw new AppError(
				'VALIDATION_ERROR',
				'Catatan detail kerusakan wajib diisi saat menarik aset dalam kondisi rusak.',
				{ field: 'note' }
			);
		}
		if (!damageEvId) {
			throw new AppError(
				'EVIDENCE_REQUIRED',
				'Foto detail kerusakan (CUSTODY_DAMAGE) wajib disertakan saat kondisi rusak.',
				{ field: 'damageEvidenceId' }
			);
		}
		if (damageEvId === input.evidenceId) {
			throw new AppError(
				'DUPLICATE_OPERATION',
				'Foto detail kerusakan harus terpisah dari foto kondisi umum pengembalian.',
				{ field: 'damageEvidenceId' }
			);
		}
	} else if (damageEvId) {
		throw new AppError(
			'VALIDATION_ERROR',
			'Foto detail kerusakan hanya boleh diisi bila kondisi pengembalian DAMAGED.',
			{ field: 'damageEvidenceId' }
		);
	}

	const requestHash = computeOperation2CHash({
		action: 'CUSTODY_RETURN',
		routeKey: `POST:/api/v1/asset-assignments/${assignmentId}/return`,
		payload: input
	});

	return runWithBoundedLockRetry(async () => {
		const preAsg = await prisma.assetAssignment.findUnique({
			where: { id: assignmentId },
			select: { id: true, employeeId: true, assetId: true }
		});

		return runInTx(undefined, async (tx) => {
			const { freshActor, replay } = await lockAndCheckOperation2C(tx, {
				clientOpId: input.clientOpId,
				actorId: actor.id,
				allL2UserIds: preAsg ? [preAsg.employeeId] : [],
				opAction: 'CUSTODY_RETURN',
				requestHash,
				requiredPolicyActions: [{ action: 'custody:return' }]
			});

			if (replay) {
				const existingAsg = await loadAssignmentOrThrow(tx, replay.resultId);
				return {
					assignment: formatLoadedAssignmentDto(freshActor, existingAsg),
					idempotentReplay: true
				};
			}

			if (!preAsg) {
				throw new AppError('NOT_FOUND', 'Data alokasi custody tidak ditemukan.');
			}

			// L3: custody(37)
			await lockCustodies(tx, [preAsg.assetId]);

			const assignment = await tx.assetAssignment.findUnique({
				where: { id: assignmentId },
				include: {
					employee: {
						select: {
							id: true,
							name: true,
							employeeCode: true,
							jobTitle: true,
							department: { select: { code: true, name: true } }
						}
					},
					events: {
						where: { kind: 'ISSUE' },
						take: 1,
						include: { document: true }
					}
				}
			});
			if (!assignment) {
				throw new AppError('NOT_FOUND', 'Data alokasi custody tidak ditemukan.');
			}
			if (assignment.employeeId !== preAsg.employeeId || assignment.assetId !== preAsg.assetId) {
				throw new RetryLockOrderError();
			}

			if (
				assignment.endedAt !== null ||
				(assignment.state !== 'WITH_EMPLOYEE' && assignment.state !== 'READY_FOR_HANDOFF')
			) {
				throw new AppError(
					'INVALID_STATUS_TRANSITION',
					assignment.state === 'IN_SERVICE'
						? 'Aset masih dalam proses servis aktif (IN_SERVICE). Selesaikan tiket perbaikan terlebih dahulu sebelum melakukan penarikan.'
						: 'Alokasi custody ini sudah ditutup sebelumnya.',
					{ state: assignment.state },
					409
				);
			}
			if (input.assignmentVersion !== undefined && assignment.version !== input.assignmentVersion) {
				throw new AppError(
					'DUPLICATE_OPERATION',
					'Versi alokasi custody telah berubah. Muat ulang halaman lalu coba lagi.',
					{
						expectedVersion: assignment.version,
						receivedVersion: input.assignmentVersion
					},
					409
				);
			}

			const issueEvent = assignment.events[0];
			if (!issueEvent || !issueEvent.document) {
				throw new AppError(
					'INTERNAL_ERROR',
					'Data kejadian atau BAST penyerahan awal tidak ditemukan.'
				);
			}
			const initialSnapshot = parseBastSnapshot(
				issueEvent.document.snapshot,
				issueEvent.document.templateVersion
			);
			const initialAccessories = extractFrozenIssueAccessories(issueEvent.accessories);

			// Cocokkan kelengkapan kembali terhadap salinan awal ISSUE (§4.1)
			const returnedMap = new Map<
				string,
				{ returnedQty: number; condition: 'NORMAL' | 'DAMAGED' }
			>();
			for (const retAcc of input.accessories ?? []) {
				const key = retAcc.name.trim().toLowerCase();
				if (returnedMap.has(key)) {
					throw new AppError(
						'VALIDATION_ERROR',
						`Kelengkapan "${retAcc.name}" dikirim lebih dari sekali.`
					);
				}
				returnedMap.set(key, {
					returnedQty: retAcc.returnedQty,
					condition: retAcc.condition
				});
			}

			const initialKeys = new Set(initialAccessories.map((a) => a.name.trim().toLowerCase()));
			for (const providedKey of returnedMap.keys()) {
				if (!initialKeys.has(providedKey)) {
					throw new AppError(
						'VALIDATION_ERROR',
						'Terdapat item kelengkapan pengembalian yang tidak termasuk dalam snapshot penyerahan awal.'
					);
				}
			}

			const shortages: string[] = [];
			const comparedAccessories: FrozenCustodyAccessory[] = initialAccessories.map((initAcc) => {
				const provided = returnedMap.get(initAcc.name.trim().toLowerCase());
				const returnedQty = provided ? provided.returnedQty : initAcc.deliveredQty;
				if (returnedQty > initAcc.deliveredQty) {
					throw new AppError(
						'VALIDATION_ERROR',
						`Jumlah dikembalikan untuk "${initAcc.name}" (${returnedQty}) melebihi jumlah yang diserahkan awal (${initAcc.deliveredQty}).`
					);
				}
				if (returnedQty < initAcc.deliveredQty) {
					shortages.push(`${initAcc.name} (${returnedQty}/${initAcc.deliveredQty})`);
				}
				return {
					name: initAcc.name,
					requiredQty: initAcc.requiredQty,
					deliveredQty: initAcc.deliveredQty,
					returnedQty,
					condition: provided?.condition ?? 'NORMAL'
				};
			});

			const decisionRef = input.missingAccessoryDecisionRef?.trim() || null;
			if (shortages.length > 0 && (!decisionRef || !input.note?.trim())) {
				throw new AppError(
					'VALIDATION_ERROR',
					`Kelengkapan belum lengkap kembali (${shortages.join(', ')}). Lengkapi aksesori atau sertakan referensi keputusan kehilangan aksesori beserta catatan oleh Admin (§4.1).`,
					{ shortages, field: 'missingAccessoryDecisionRef' },
					422
				);
			}

			// L4: Kunci & validasi bukti foto pengembalian (+ foto detail kerusakan bila DAMAGED)
			await validateMultiPurposeEvidencesUnused(tx, {
				actor: freshActor,
				entries: [
					{
						evidenceId: input.evidenceId,
						expectedPurpose: 'CUSTODY_RETURN',
						actionLabel: 'pengembalian aset custody'
					},
					...(damageEvId
						? [
								{
									evidenceId: damageEvId,
									expectedPurpose: 'CUSTODY_DAMAGE' as const,
									actionLabel: 'detail kerusakan aset custody'
								}
							]
						: [])
				]
			});

			const [returnEvidence, damageEvidence, officerRow] = await Promise.all([
				tx.evidence.findUniqueOrThrow({
					where: { id: input.evidenceId },
					include: { location: { select: { id: true, name: true, isActive: true } } }
				}),
				damageEvId
					? tx.evidence.findUniqueOrThrow({ where: { id: damageEvId } })
					: Promise.resolve(null),
				tx.user.findUniqueOrThrow({
					where: { id: freshActor.id },
					select: { id: true, name: true }
				})
			]);
			if (!returnEvidence.contentSha256 || (damageEvidence && !damageEvidence.contentSha256)) {
				throw new AppError(
					'VALIDATION_ERROR',
					'Foto bukti pengembalian wajib memiliki hash integritas SHA-256.'
				);
			}

			// L5: Kunci baris Asset
			trackAssetRowLockInTest(tx, assignment.assetId);
			await tx.$queryRaw`SELECT id FROM "Asset" WHERE id = ${assignment.assetId} FOR UPDATE`;

			const asset = await tx.asset.findUnique({
				where: { id: assignment.assetId },
				select: {
					id: true,
					code: true,
					name: true,
					serialNumber: true,
					status: true,
					version: true,
					cpu: true,
					ramGb: true,
					ramType: true,
					storageGb: true,
					storageType: true,
					os: true,
					osEdition: true,
					hostname: true,
					category: { select: { name: true } },
					homeLocation: { select: { id: true, name: true, isActive: true } }
				}
			});
			if (!asset || asset.status !== 'ASSIGNED') {
				throw new AppError(
					'INVALID_STATUS_TRANSITION',
					'Status barang saat ini bukan ASSIGNED.',
					{ status: asset?.status ?? null },
					409
				);
			}
			if (input.assetVersion !== undefined && asset.version !== input.assetVersion) {
				throw new AppError(
					'DUPLICATE_OPERATION',
					'Versi barang telah berubah. Muat ulang halaman lalu coba lagi.',
					{ expectedVersion: asset.version, receivedVersion: input.assetVersion },
					409
				);
			}

			let resolvedLocationId: string | null = null;
			let resolvedLocationName = 'Kantor / Lokasi Tercatat Sistem';
			if (input.locationId) {
				const loc = await tx.location.findUnique({
					where: { id: input.locationId },
					select: { id: true, name: true, isActive: true }
				});
				if (!loc || !loc.isActive) {
					throw new AppError('VALIDATION_ERROR', 'Lokasi resmi tidak ditemukan atau nonaktif.', {
						field: 'locationId'
					});
				}
				resolvedLocationId = loc.id;
				resolvedLocationName = loc.name;
			} else if (returnEvidence.location && returnEvidence.location.isActive) {
				resolvedLocationId = returnEvidence.location.id;
				resolvedLocationName = returnEvidence.location.name;
			} else if (asset.homeLocation && asset.homeLocation.isActive) {
				resolvedLocationId = asset.homeLocation.id;
				resolvedLocationName = asset.homeLocation.name;
			}

			const now = new Date();
			const nextAssetStatus = input.condition === 'DAMAGED' ? 'DAMAGED' : 'AVAILABLE';

			const claimedAsg = await tx.assetAssignment.updateMany({
				where: {
					id: assignment.id,
					state: assignment.state,
					endedAt: null,
					version: assignment.version
				},
				data: {
					state: 'CLOSED',
					endedAt: now,
					endedById: freshActor.id,
					endReason: 'RETURNED',
					version: { increment: 1 }
				}
			});
			if (claimedAsg.count !== 1) {
				throw new AppError(
					'DUPLICATE_OPERATION',
					'Alokasi custody berubah secara bersamaan.',
					{ assignmentId: assignment.id },
					409
				);
			}

			const returnEvent = await tx.custodyEvent.create({
				data: {
					assignmentId: assignment.id,
					kind: 'RETURN',
					actorId: freshActor.id,
					occurredAt: now,
					locationId: resolvedLocationId,
					condition: input.condition,
					note: input.note?.trim() || null,
					decisionRef: shortages.length > 0 ? decisionRef : null,
					accessories: comparedAccessories as unknown as Prisma.InputJsonValue,
					evidenceId: returnEvidence.id,
					damageEvidenceId: damageEvidence?.id ?? null
				}
			});

			const [seq] = await tx.$queryRaw<{ n: bigint }[]>`SELECT nextval('bast_return_seq') AS n`;
			const documentNo = `BAST-K-${getWibYear(now)}-${String(seq.n).padStart(6, '0')}`;

			const snapshot: BastSnapshotV1 = parseBastSnapshot(
				{
					companyName: getCompanyName(),
					documentNo,
					kind: 'RETURN',
					initialIssueDocumentNo: issueEvent.document.documentNo,
					issuedAt: now.toISOString(),
					timeZone: 'Asia/Jakarta',
					locationName: resolvedLocationName,
					assignmentId: assignment.id,
					employee: {
						id: assignment.employee.id,
						name: assignment.employee.name,
						employeeCode:
							assignment.employee.employeeCode?.trim() || initialSnapshot.employee.employeeCode,
						departmentCode:
							assignment.employee.department?.code || initialSnapshot.employee.departmentCode,
						departmentName:
							assignment.employee.department?.name || initialSnapshot.employee.departmentName,
						jobTitle: assignment.employee.jobTitle?.trim() || initialSnapshot.employee.jobTitle
					},
					officer: {
						id: officerRow.id,
						name: officerRow.name
					},
					asset: {
						id: asset.id,
						code: asset.code,
						name: asset.name,
						categoryName: asset.category.name,
						serialNumber: asset.serialNumber,
						cpu: asset.cpu,
						ramGb: asset.ramGb,
						ramType: asset.ramType,
						storageGb: asset.storageGb,
						storageType: asset.storageType,
						os: asset.os,
						osEdition: asset.osEdition,
						hostname: asset.hostname
					},
					condition: input.condition,
					accessories: comparedAccessories,
					note: input.note?.trim() || null,
					decisionRef: shortages.length > 0 ? decisionRef : null,
					evidence: {
						id: returnEvidence.id,
						contentSha256: returnEvidence.contentSha256,
						takenAtDevice: returnEvidence.takenAtDevice.toISOString(),
						receivedAtServer: returnEvidence.receivedAtServer.toISOString()
					},
					damageEvidence: damageEvidence
						? {
								id: damageEvidence.id,
								contentSha256: damageEvidence.contentSha256!,
								takenAtDevice: damageEvidence.takenAtDevice.toISOString(),
								receivedAtServer: damageEvidence.receivedAtServer.toISOString()
							}
						: null
				},
				1
			);

			const bastDoc = await tx.custodyDocument.create({
				data: {
					eventId: returnEvent.id,
					documentNo,
					issuedAt: now,
					issuedById: freshActor.id,
					templateVersion: 1,
					snapshot: snapshot as unknown as Prisma.InputJsonValue
				}
			});

			const claimedAsset = await tx.asset.updateMany({
				where: {
					id: asset.id,
					status: 'ASSIGNED',
					version: asset.version
				},
				data: {
					status: nextAssetStatus,
					version: { increment: 1 }
				}
			});
			if (claimedAsset.count !== 1) {
				throw new AppError(
					'DUPLICATE_OPERATION',
					'Status atau versi barang berubah secara bersamaan.',
					{ assetId: asset.id },
					409
				);
			}

			let openedMaintenanceTicketId: string | null = null;
			if (input.condition === 'DAMAGED') {
				const maintTicket = await tx.maintenanceTicket.create({
					data: {
						assetId: asset.id,
						kind: 'REPAIR',
						status: 'OPEN',
						priority: 2,
						problem: `Kerusakan saat penarikan alokasi tetap (${documentNo}): ${input.note!.trim()}`,
						openedById: freshActor.id
					}
				});
				openedMaintenanceTicketId = maintTicket.id;

				await writeAuditLog(tx, {
					actorId: freshActor.id,
					action: 'MAINTENANCE_TICKET_OPENED',
					entityType: 'MaintenanceTicket',
					entityId: maintTicket.id,
					after: {
						assetId: asset.id,
						assetCode: asset.code,
						kind: 'REPAIR',
						status: 'OPEN',
						triggeredByCustodyReturnId: returnEvent.id,
						documentNo
					},
					ip: ip ?? null
				});
			}

			await recordOperation2C(tx, {
				clientOpId: input.clientOpId,
				actorId: freshActor.id,
				action: 'CUSTODY_RETURN',
				requestHash,
				resultType: 'AssetAssignment',
				resultId: assignment.id
			});

			await writeAuditLog(tx, {
				actorId: freshActor.id,
				action: 'CUSTODY_RETURNED',
				entityType: 'AssetAssignment',
				entityId: assignment.id,
				before: { state: assignment.state, endedAt: null },
				after: {
					state: 'CLOSED',
					endReason: 'RETURNED',
					condition: input.condition,
					documentNo,
					...(shortages.length > 0 ? { shortages, decisionRef } : {}),
					...(openedMaintenanceTicketId ? { openedMaintenanceTicketId } : {})
				},
				ip: ip ?? null
			});

			await writeAuditLog(tx, {
				actorId: freshActor.id,
				action: 'ASSET_STATUS_CHANGED',
				entityType: 'Asset',
				entityId: asset.id,
				before: { status: 'ASSIGNED', version: asset.version },
				after: {
					status: nextAssetStatus,
					version: asset.version + 1,
					assignmentId: assignment.id
				},
				ip: ip ?? null
			});

			await writeAuditLog(tx, {
				actorId: freshActor.id,
				action: 'BAST_ISSUED',
				entityType: 'CustodyDocument',
				entityId: bastDoc.id,
				after: {
					assignmentId: assignment.id,
					eventId: returnEvent.id,
					documentNo,
					kind: 'RETURN',
					initialIssueDocumentNo: issueEvent.document.documentNo
				},
				ip: ip ?? null
			});

			const full = await loadAssignmentOrThrow(tx, assignment.id);
			return {
				assignment: formatLoadedAssignmentDto(freshActor, full),
				...(openedMaintenanceTicketId ? { openedMaintenanceTicketId } : {}),
				idempotentReplay: false
			};
		});
	});
}

export async function declareCustodyLost(
	actor: PolicyUser | null | undefined,
	assignmentId: string,
	rawBody: unknown,
	ip?: string
) {
	assertCan(actor, 'custody:return');
	assertCan(actor, 'asset:set_terminal_status');
	const input: z.infer<typeof declareCustodyLostSchema> = declareCustodyLostSchema.parse(rawBody);

	const requestHash = computeOperation2CHash({
		action: 'CUSTODY_LOST',
		routeKey: `POST:/api/v1/asset-assignments/${assignmentId}/lost`,
		payload: input
	});

	return runWithBoundedLockRetry(async () => {
		const preAsg = await prisma.assetAssignment.findUnique({
			where: { id: assignmentId },
			select: { id: true, employeeId: true, assetId: true }
		});

		return runInTx(undefined, async (tx) => {
			const { freshActor, replay } = await lockAndCheckOperation2C(tx, {
				clientOpId: input.clientOpId,
				actorId: actor.id,
				allL2UserIds: preAsg ? [preAsg.employeeId] : [],
				opAction: 'CUSTODY_LOST',
				requestHash,
				requiredPolicyActions: [
					{ action: 'custody:return' },
					{ action: 'asset:set_terminal_status' }
				]
			});

			if (replay) {
				const existingAsg = await loadAssignmentOrThrow(tx, replay.resultId);
				return {
					assignment: formatLoadedAssignmentDto(freshActor, existingAsg),
					idempotentReplay: true
				};
			}

			if (!preAsg) {
				throw new AppError('NOT_FOUND', 'Data alokasi custody tidak ditemukan.');
			}

			await lockCustodies(tx, [preAsg.assetId]);

			const assignment = await tx.assetAssignment.findUnique({
				where: { id: assignmentId }
			});
			if (!assignment) {
				throw new AppError('NOT_FOUND', 'Data alokasi custody tidak ditemukan.');
			}
			if (assignment.employeeId !== preAsg.employeeId || assignment.assetId !== preAsg.assetId) {
				throw new RetryLockOrderError();
			}
			if (
				assignment.endedAt !== null ||
				(assignment.state !== 'WITH_EMPLOYEE' && assignment.state !== 'READY_FOR_HANDOFF')
			) {
				throw new AppError(
					'INVALID_STATUS_TRANSITION',
					assignment.state === 'IN_SERVICE'
						? 'Aset sedang dalam servis aktif (IN_SERVICE). Selesaikan tiket servis terlebih dahulu.'
						: 'Alokasi custody ini sudah ditutup sebelumnya.',
					{ state: assignment.state },
					409
				);
			}
			if (input.assignmentVersion !== undefined && assignment.version !== input.assignmentVersion) {
				throw new AppError(
					'DUPLICATE_OPERATION',
					'Versi alokasi custody telah berubah. Muat ulang halaman lalu coba lagi.',
					{ expectedVersion: assignment.version, receivedVersion: input.assignmentVersion },
					409
				);
			}

			trackAssetRowLockInTest(tx, assignment.assetId);
			await tx.$queryRaw`SELECT id FROM "Asset" WHERE id = ${assignment.assetId} FOR UPDATE`;

			const asset = await tx.asset.findUnique({
				where: { id: assignment.assetId },
				select: { id: true, code: true, status: true, version: true }
			});
			if (!asset || asset.status !== 'ASSIGNED') {
				throw new AppError(
					'INVALID_STATUS_TRANSITION',
					'Status barang saat ini bukan ASSIGNED.',
					{ status: asset?.status ?? null },
					409
				);
			}
			if (input.assetVersion !== undefined && asset.version !== input.assetVersion) {
				throw new AppError(
					'DUPLICATE_OPERATION',
					'Versi barang telah berubah. Muat ulang halaman lalu coba lagi.',
					{ expectedVersion: asset.version, receivedVersion: input.assetVersion },
					409
				);
			}

			const now = new Date();
			const claimedAsg = await tx.assetAssignment.updateMany({
				where: {
					id: assignment.id,
					state: assignment.state,
					endedAt: null,
					version: assignment.version
				},
				data: {
					state: 'CLOSED',
					endedAt: now,
					endedById: freshActor.id,
					endReason: 'LOST',
					version: { increment: 1 }
				}
			});
			if (claimedAsg.count !== 1) {
				throw new AppError(
					'DUPLICATE_OPERATION',
					'Alokasi custody berubah secara bersamaan.',
					{ assignmentId: assignment.id },
					409
				);
			}

			await tx.custodyEvent.create({
				data: {
					assignmentId: assignment.id,
					kind: 'LOST',
					actorId: freshActor.id,
					occurredAt: now,
					condition: null,
					decisionRef: input.decisionRef.trim(),
					note: input.note.trim(),
					accessories: [] as unknown as Prisma.InputJsonValue,
					evidenceId: null,
					damageEvidenceId: null
				}
			});

			const claimedAsset = await tx.asset.updateMany({
				where: {
					id: asset.id,
					status: 'ASSIGNED',
					version: asset.version
				},
				data: {
					status: 'LOST',
					version: { increment: 1 }
				}
			});
			if (claimedAsset.count !== 1) {
				throw new AppError(
					'DUPLICATE_OPERATION',
					'Status atau versi barang berubah secara bersamaan.',
					{ assetId: asset.id },
					409
				);
			}

			await recordOperation2C(tx, {
				clientOpId: input.clientOpId,
				actorId: freshActor.id,
				action: 'CUSTODY_LOST',
				requestHash,
				resultType: 'AssetAssignment',
				resultId: assignment.id
			});

			await writeAuditLog(tx, {
				actorId: freshActor.id,
				action: 'CUSTODY_LOST',
				entityType: 'AssetAssignment',
				entityId: assignment.id,
				before: { state: assignment.state, endedAt: null },
				after: {
					state: 'CLOSED',
					endReason: 'LOST',
					decisionRef: input.decisionRef.trim()
				},
				ip: ip ?? null
			});

			await writeAuditLog(tx, {
				actorId: freshActor.id,
				action: 'ASSET_STATUS_CHANGED',
				entityType: 'Asset',
				entityId: asset.id,
				before: { status: 'ASSIGNED', version: asset.version },
				after: {
					status: 'LOST',
					version: asset.version + 1,
					assignmentId: assignment.id,
					decisionRef: input.decisionRef.trim()
				},
				ip: ip ?? null
			});

			const full = await loadAssignmentOrThrow(tx, assignment.id);
			return {
				assignment: formatLoadedAssignmentDto(freshActor, full),
				idempotentReplay: false
			};
		});
	});
}

export async function handoffCustodyServiceOut(
	actor: PolicyUser | null | undefined,
	assignmentId: string,
	rawBody: unknown,
	ip?: string
) {
	assertCan(actor, 'custody:service');
	const input: z.infer<typeof handoffCustodyServiceOutSchema> =
		handoffCustodyServiceOutSchema.parse(rawBody);

	const requestHash = computeOperation2CHash({
		action: 'CUSTODY_SERVICE_OUT',
		routeKey: `POST:/api/v1/asset-assignments/${assignmentId}/service-out`,
		payload: input
	});

	return runWithBoundedLockRetry(async () => {
		const preAsg = await prisma.assetAssignment.findUnique({
			where: { id: assignmentId },
			select: { id: true, employeeId: true, assetId: true }
		});

		return runInTx(undefined, async (tx) => {
			const { freshActor, replay } = await lockAndCheckOperation2C(tx, {
				clientOpId: input.clientOpId,
				actorId: actor.id,
				allL2UserIds: preAsg ? [preAsg.employeeId] : [],
				opAction: 'CUSTODY_SERVICE_OUT',
				requestHash,
				requiredPolicyActions: [{ action: 'custody:service' }]
			});

			if (replay) {
				const existingAsg = await loadAssignmentOrThrow(tx, replay.resultId);
				return {
					assignment: formatLoadedAssignmentDto(freshActor, existingAsg),
					idempotentReplay: true
				};
			}

			if (!preAsg) {
				throw new AppError('NOT_FOUND', 'Data alokasi custody tidak ditemukan.');
			}

			// L3: ticket(32) -> custody(37)
			await assertNoOpenClearance(tx, preAsg.employeeId);
			await lockTicket(tx, input.ticketId);
			await lockCustodies(tx, [preAsg.assetId]);

			const [assignment, ticket] = await Promise.all([
				tx.assetAssignment.findUnique({
					where: { id: assignmentId },
					include: {
						employee: { select: { id: true, isActive: true } },
						events: {
							where: { kind: 'ISSUE' },
							take: 1
						}
					}
				}),
				tx.maintenanceTicket.findUnique({
					where: { id: input.ticketId },
					select: {
						id: true,
						assetId: true,
						assignmentId: true,
						status: true,
						outcome: true
					}
				})
			]);

			if (!assignment) {
				throw new AppError('NOT_FOUND', 'Data alokasi custody tidak ditemukan.');
			}
			if (assignment.employeeId !== preAsg.employeeId || assignment.assetId !== preAsg.assetId) {
				throw new RetryLockOrderError();
			}
			if (assignment.endedAt !== null || assignment.state !== 'READY_FOR_HANDOFF') {
				throw new AppError(
					'INVALID_STATUS_TRANSITION',
					'Penyerahan ulang pascaservis hanya dapat dilakukan saat custody berstatus READY_FOR_HANDOFF.',
					{ state: assignment.state },
					409
				);
			}
			if (!assignment.employee.isActive) {
				throw new AppError(
					'INVALID_STATUS_TRANSITION',
					'Akun karyawan pemegang sedang nonaktif. Lakukan penarikan resmi (RETURN) alih-alih penyerahan ulang.',
					{ employeeId: assignment.employeeId },
					409
				);
			}
			if (input.assignmentVersion !== undefined && assignment.version !== input.assignmentVersion) {
				throw new AppError(
					'DUPLICATE_OPERATION',
					'Versi alokasi custody telah berubah. Muat ulang halaman lalu coba lagi.',
					{ expectedVersion: assignment.version, receivedVersion: input.assignmentVersion },
					409
				);
			}
			if (
				!ticket ||
				ticket.assignmentId !== assignment.id ||
				ticket.assetId !== assignment.assetId ||
				ticket.status !== 'DONE' ||
				ticket.outcome !== 'REPAIRED'
			) {
				throw new AppError(
					'VALIDATION_ERROR',
					'Tiket perbaikan rujukan tidak valid atau belum selesai dengan hasil REPAIRED.',
					{ field: 'ticketId' },
					422
				);
			}

			const existingServiceOut = await tx.custodyEvent.count({
				where: { ticketId: ticket.id, kind: 'SERVICE_OUT' }
			});
			if (existingServiceOut > 0) {
				throw new AppError(
					'DUPLICATE_OPERATION',
					'Tiket servis ini sudah memiliki pencatatan penyerahan ulang (SERVICE_OUT).',
					{ ticketId: ticket.id },
					409
				);
			}

			if (input.locationId) {
				const loc = await tx.location.findUnique({
					where: { id: input.locationId },
					select: { id: true, isActive: true }
				});
				if (!loc || !loc.isActive) {
					throw new AppError('VALIDATION_ERROR', 'Lokasi resmi tidak ditemukan atau nonaktif.', {
						field: 'locationId'
					});
				}
			}

			// L4: bukti foto CUSTODY_SERVICE_OUT
			await validateMultiPurposeEvidencesUnused(tx, {
				actor: freshActor,
				entries: [
					{
						evidenceId: input.evidenceId,
						expectedPurpose: 'CUSTODY_SERVICE_OUT',
						actionLabel: 'penyerahan ulang pascaservis'
					}
				]
			});

			// L5: Asset row lock (status tetap ASSIGNED, version naik)
			trackAssetRowLockInTest(tx, assignment.assetId);
			await tx.$queryRaw`SELECT id FROM "Asset" WHERE id = ${assignment.assetId} FOR UPDATE`;

			const asset = await tx.asset.findUnique({
				where: { id: assignment.assetId },
				select: { id: true, status: true, version: true }
			});
			if (!asset || asset.status !== 'ASSIGNED') {
				throw new AppError(
					'INVALID_STATUS_TRANSITION',
					'Status barang saat ini bukan ASSIGNED.',
					{ status: asset?.status ?? null },
					409
				);
			}

			const now = new Date();
			const claimedAsg = await tx.assetAssignment.updateMany({
				where: {
					id: assignment.id,
					state: 'READY_FOR_HANDOFF',
					endedAt: null,
					version: assignment.version
				},
				data: {
					state: 'WITH_EMPLOYEE',
					version: { increment: 1 }
				}
			});
			if (claimedAsg.count !== 1) {
				throw new AppError(
					'DUPLICATE_OPERATION',
					'Status custody berubah secara bersamaan.',
					{ assignmentId: assignment.id },
					409
				);
			}

			const frozenAccessories = extractFrozenIssueAccessories(
				assignment.events[0]?.accessories ?? []
			);

			await tx.custodyEvent.create({
				data: {
					assignmentId: assignment.id,
					kind: 'SERVICE_OUT',
					actorId: freshActor.id,
					occurredAt: now,
					locationId: input.locationId ?? null,
					ticketId: ticket.id,
					condition: 'NORMAL',
					note: input.note?.trim() || null,
					accessories: frozenAccessories as unknown as Prisma.InputJsonValue,
					evidenceId: input.evidenceId
				}
			});

			await tx.asset.updateMany({
				where: { id: asset.id, status: 'ASSIGNED', version: asset.version },
				data: { version: { increment: 1 } }
			});

			await recordOperation2C(tx, {
				clientOpId: input.clientOpId,
				actorId: freshActor.id,
				action: 'CUSTODY_SERVICE_OUT',
				requestHash,
				resultType: 'AssetAssignment',
				resultId: assignment.id
			});

			await writeAuditLog(tx, {
				actorId: freshActor.id,
				action: 'CUSTODY_SERVICE_OUT',
				entityType: 'AssetAssignment',
				entityId: assignment.id,
				before: { state: 'READY_FOR_HANDOFF' },
				after: {
					state: 'WITH_EMPLOYEE',
					ticketId: ticket.id,
					evidenceId: input.evidenceId
				},
				ip: ip ?? null
			});

			const full = await loadAssignmentOrThrow(tx, assignment.id);
			return {
				assignment: formatLoadedAssignmentDto(freshActor, full),
				idempotentReplay: false
			};
		});
	});
}

async function resolveVerifiedPhotoForBast(
	evidenceId: string,
	expectedSha256: string
): Promise<{
	photoBuffer: Buffer | null;
	purgedAtIso: string | null;
	purgeReason: string | null;
	wasPurged: boolean;
}> {
	const evRow = await prisma.evidence.findUnique({
		where: { id: evidenceId },
		select: {
			id: true,
			imageKey: true,
			contentSha256: true,
			purgedAt: true,
			purgePendingAt: true,
			purgeReason: true
		}
	});
	if (!evRow) {
		throw new AppError('INTERNAL_ERROR', 'Metadata bukti foto BAST tidak ditemukan.');
	}

	if (evRow.purgedAt || evRow.purgePendingAt) {
		return {
			photoBuffer: null,
			purgedAtIso: (evRow.purgedAt ?? evRow.purgePendingAt)!.toISOString(),
			purgeReason: evRow.purgeReason ?? 'RETENTION_EXPIRED',
			wasPurged: true
		};
	}

	let buffer: Buffer;
	try {
		buffer = await readPrivateEvidenceFile(evRow.imageKey);
	} catch {
		// Periksa ulang apakah retensi baru saja mengklaim/menghapus file di tengah pembacaan
		const recheck = await prisma.evidence.findUnique({
			where: { id: evidenceId },
			select: { purgedAt: true, purgePendingAt: true, purgeReason: true }
		});
		if (recheck && (recheck.purgedAt || recheck.purgePendingAt)) {
			return {
				photoBuffer: null,
				purgedAtIso: (recheck.purgedAt ?? recheck.purgePendingAt)!.toISOString(),
				purgeReason: recheck.purgeReason ?? 'RETENTION_EXPIRED',
				wasPurged: true
			};
		}
		throw new AppError(
			'INTERNAL_ERROR',
			'Berkas foto bukti BAST hilang tanpa penanda retensi yang sah.'
		);
	}

	const actualSha = createHash('sha256').update(buffer).digest('hex');
	if (
		actualSha !== expectedSha256 ||
		(evRow.contentSha256 !== null && actualSha !== evRow.contentSha256)
	) {
		throw new AppError(
			'INTERNAL_ERROR',
			'Integritas hash SHA-256 berkas foto bukti BAST tidak cocok.'
		);
	}

	return {
		photoBuffer: buffer,
		purgedAtIso: null,
		purgeReason: null,
		wasPurged: false
	};
}

export async function downloadCustodyDocumentPdf(
	actor: PolicyUser | null | undefined,
	documentId: string,
	ip?: string
): Promise<{ documentNo: string; pdfBuffer: Buffer }> {
	assertCan(actor, 'custody:document');

	const docRow = await prisma.custodyDocument.findUnique({
		where: { id: documentId }
	});
	if (!docRow) {
		throw new AppError('NOT_FOUND', 'Dokumen BAST tidak ditemukan.');
	}

	const snapshot = parseBastSnapshot(docRow.snapshot, docRow.templateVersion);

	// 1. Baca & verifikasi foto di luar transaksi, lalu render PDF di luar transaksi (§4.3)
	let photoState = await resolveVerifiedPhotoForBast(
		snapshot.evidence.id,
		snapshot.evidence.contentSha256
	);
	let pdfBuffer = await renderBastPdf(docRow.snapshot, docRow.templateVersion, photoState);

	// 2. Cek ulang sesi, izin, dan status retensi; jika retensi berubah selama render, buang hasil berfoto dan render ulang tanpa foto (§4.3)
	for (let pass = 0; pass < 2; pass += 1) {
		const retentionChanged = await runInTx(undefined, async (tx) => {
			await lockUsers(tx, [actor.id]);
			const freshActor = await tx.user.findUnique({
				where: { id: actor.id },
				select: { id: true, role: true, isActive: true }
			});
			assertCan(freshActor, 'custody:document');

			const freshEv = await tx.evidence.findUnique({
				where: { id: snapshot.evidence.id },
				select: { purgedAt: true, purgePendingAt: true, purgeReason: true }
			});
			if (!freshEv) {
				throw new AppError('INTERNAL_ERROR', 'Metadata bukti foto BAST tidak ditemukan.');
			}

			const nowPurged = Boolean(freshEv.purgedAt || freshEv.purgePendingAt);
			if (!photoState.wasPurged && nowPurged) {
				photoState = {
					photoBuffer: null,
					purgedAtIso: (freshEv.purgedAt ?? freshEv.purgePendingAt)!.toISOString(),
					purgeReason: freshEv.purgeReason ?? 'RETENTION_EXPIRED',
					wasPurged: true
				};
				return true;
			}

			await writeAuditLog(tx, {
				actorId: actor.id,
				action: 'BAST_DOWNLOADED',
				entityType: 'CustodyDocument',
				entityId: docRow.id,
				after: {
					documentNo: docRow.documentNo,
					assignmentId: snapshot.assignmentId,
					kind: snapshot.kind,
					photoPurged: nowPurged
				},
				ip: ip ?? null
			});

			return false;
		});

		if (!retentionChanged) {
			break;
		}
		pdfBuffer = await renderBastPdf(docRow.snapshot, docRow.templateVersion, photoState);
	}

	return {
		documentNo: docRow.documentNo,
		pdfBuffer
	};
}
