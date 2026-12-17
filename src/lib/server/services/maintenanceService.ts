import { ordinaryAssetSelect } from '$lib/server/dto';
import { Prisma, type MaintenanceKind, type MaintenanceStatus } from '@prisma/client';
import type { z } from 'zod';
import { DEFAULT_TX_OPTIONS, writeAuditLog } from '$lib/server/audit';
import { prisma } from '$lib/server/db';
import { requireActiveMasters } from './cmdbService';
import { extractFrozenIssueAccessories } from './custodyService';
import { validateMultiPurposeEvidencesUnused } from './evidenceService';
import { computeOperation2CHash, lockAndCheckOperation2C, recordOperation2C } from './operation2c';
import {
	lockCustodies,
	lockEvidences,
	lockMasters,
	lockTicket,
	lockUsers,
	trackAssetRowLockInTest
} from '$lib/server/locks';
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
	},
	assignment: {
		select: {
			id: true,
			state: true,
			assignedAt: true,
			employee: {
				select: {
					id: true,
					name: true,
					email: true,
					employeeCode: true,
					jobTitle: true
				}
			}
		}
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
	const clientOpId = input.clientOpId?.trim() || null;
	const requestHash = clientOpId
		? computeOperation2CHash({
				action: 'MAINTENANCE_START',
				routeKey: `POST:/api/v1/maintenance-tickets/${ticketId}/start`,
				payload: input
			})
		: null;

	for (let attempt = 0; attempt < 2; attempt += 1) {
		// Pre-read untuk mengetahui karyawan pemegang bila aset berstatus custody sebelum mengambil L2 (§2.2)
		const preTicket = await prisma.maintenanceTicket.findUnique({
			where: { id: ticketId },
			select: {
				id: true,
				assetId: true,
				assignmentId: true
			}
		});
		const preOpenCustody = preTicket
			? await prisma.assetAssignment.findFirst({
					where: { assetId: preTicket.assetId, endedAt: null },
					select: { id: true, employeeId: true, assetId: true }
				})
			: null;

		let shouldRetryLock = false;
		const txRes = await prisma.$transaction(async (tx) => {
			let freshActor: PolicyUser;
			if (clientOpId && requestHash) {
				const opCheck = await lockAndCheckOperation2C(tx, {
					clientOpId,
					actorId: actor.id,
					allL2UserIds: preOpenCustody ? [preOpenCustody.employeeId] : [],
					opAction: 'MAINTENANCE_START',
					requestHash,
					requiredPolicyActions: [
						{ action: 'maintenance:manage' },
						...(preOpenCustody || input.assignmentId
							? [{ action: 'custody:service' as const }]
							: [])
					]
				});
				freshActor = opCheck.freshActor;
				if (opCheck.replay) {
					const replayed = await tx.maintenanceTicket.findUniqueOrThrow({
						where: { id: opCheck.replay.resultId },
						include: MAINTENANCE_TICKET_INCLUDE
					});
					return { ticket: replayed, idempotentReplay: true, retry: false as const };
				}
			} else {
				await lockUsers(tx, preOpenCustody ? [actor.id, preOpenCustody.employeeId] : [actor.id]);
				const foundActor = await tx.user.findUnique({
					where: { id: actor.id },
					select: { id: true, role: true, isActive: true }
				});
				assertCan(foundActor, 'maintenance:manage');
				if (preOpenCustody || input.assignmentId) {
					assertCan(foundActor, 'custody:service');
				}
				freshActor = foundActor;
			}

			// L3: ticket(32) -> master(33) -> custody(37)
			await lockTicket(tx, ticketId);

			let vendorName: string | null = null;
			if (vendorId) {
				await requireActiveMasters(tx, null, vendorId);
				vendorName = (
					await tx.vendor.findUniqueOrThrow({ where: { id: vendorId }, select: { name: true } })
				).name;
			}

			if (preTicket && (preOpenCustody || input.assignmentId)) {
				await lockCustodies(tx, [preTicket.assetId]);
			}

			const existing = await tx.maintenanceTicket.findUnique({
				where: { id: ticketId },
				include: { asset: { select: ordinaryAssetSelect } }
			});
			if (!existing) {
				throw new AppError('NOT_FOUND', 'Tiket perbaikan tidak ditemukan.');
			}

			const openCustody = await tx.assetAssignment.findFirst({
				where: { assetId: existing.assetId, endedAt: null },
				include: {
					events: {
						where: { kind: 'ISSUE' },
						take: 1
					}
				}
			});

			if (
				openCustody &&
				(!preOpenCustody || preOpenCustody.employeeId !== openCustody.employeeId)
			) {
				shouldRetryLock = true;
				return { ticket: null, idempotentReplay: false, retry: true as const };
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

			let linkedAssignmentId: string | null = null;
			let serviceInCondition: 'NORMAL' | 'DAMAGED' = 'NORMAL';
			let serviceInDamageEvidenceId: string | null = null;

			if (existing.asset.status === 'ASSIGNED' || openCustody) {
				assertCan(freshActor, 'custody:service');
				if (
					!openCustody ||
					(openCustody.state !== 'WITH_EMPLOYEE' && openCustody.state !== 'READY_FOR_HANDOFF')
				) {
					throw new AppError(
						'INVALID_STATUS_TRANSITION',
						'Aset custody tidak dalam status yang dapat masuk servis (wajib WITH_EMPLOYEE atau READY_FOR_HANDOFF).',
						{ state: openCustody?.state ?? null },
						409
					);
				}
				if (!input.assignmentId || input.assignmentId !== openCustody.id) {
					throw new AppError(
						'VALIDATION_ERROR',
						'Aset sedang dalam alokasi tetap (ASSIGNED). Sertakan assignmentId yang sesuai untuk memulai servis sementara (§4.2).',
						{ field: 'assignmentId', expectedAssignmentId: openCustody.id }
					);
				}
				if (!input.serviceInEvidenceId) {
					throw new AppError(
						'EVIDENCE_REQUIRED',
						'Foto bukti penerimaan servis (CUSTODY_SERVICE_IN) wajib disertakan untuk aset custody (§4.2).',
						{ field: 'serviceInEvidenceId' }
					);
				}

				serviceInCondition = input.serviceInCondition ?? 'NORMAL';
				serviceInDamageEvidenceId = input.serviceInDamageEvidenceId?.trim() || null;
				if (serviceInCondition === 'DAMAGED') {
					if (!serviceInDamageEvidenceId) {
						throw new AppError(
							'EVIDENCE_REQUIRED',
							'Foto detail kerusakan (CUSTODY_DAMAGE) wajib disertakan saat kondisi penerimaan servis DAMAGED.',
							{ field: 'serviceInDamageEvidenceId' }
						);
					}
					if (serviceInDamageEvidenceId === input.serviceInEvidenceId) {
						throw new AppError(
							'DUPLICATE_OPERATION',
							'Foto detail kerusakan harus terpisah dari foto penerimaan servis.',
							{ field: 'serviceInDamageEvidenceId' }
						);
					}
					if (!input.serviceInNote?.trim()) {
						throw new AppError(
							'VALIDATION_ERROR',
							'Catatan kerusakan wajib diisi saat kondisi penerimaan servis DAMAGED.',
							{ field: 'serviceInNote' }
						);
					}
				} else if (serviceInDamageEvidenceId) {
					throw new AppError(
						'VALIDATION_ERROR',
						'Foto detail kerusakan hanya boleh diisi bila kondisi penerimaan servis DAMAGED.',
						{ field: 'serviceInDamageEvidenceId' }
					);
				}

				if (input.serviceInLocationId) {
					const loc = await tx.location.findUnique({
						where: { id: input.serviceInLocationId },
						select: { id: true, isActive: true }
					});
					if (!loc || !loc.isActive) {
						throw new AppError(
							'VALIDATION_ERROR',
							'Lokasi resmi penerimaan servis tidak ditemukan atau nonaktif.',
							{ field: 'serviceInLocationId' }
						);
					}
				}

				// L4: Kunci & validasi foto CUSTODY_SERVICE_IN (+ CUSTODY_DAMAGE bila ada)
				await validateMultiPurposeEvidencesUnused(tx, {
					actor: freshActor,
					entries: [
						{
							evidenceId: input.serviceInEvidenceId,
							expectedPurpose: 'CUSTODY_SERVICE_IN',
							actionLabel: 'penerimaan servis aset custody'
						},
						...(serviceInDamageEvidenceId
							? [
									{
										evidenceId: serviceInDamageEvidenceId,
										expectedPurpose: 'CUSTODY_DAMAGE' as const,
										actionLabel: 'detail kerusakan servis custody'
									}
								]
							: [])
					]
				});

				linkedAssignmentId = openCustody.id;
			} else if (input.assignmentId || input.serviceInEvidenceId) {
				throw new AppError(
					'VALIDATION_ERROR',
					'Parameter custody servis hanya berlaku untuk barang berstatus ASSIGNED.',
					{ assetStatus: existing.asset.status }
				);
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
					...(linkedAssignmentId ? { assignmentId: linkedAssignmentId } : {}),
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

			if (linkedAssignmentId && openCustody) {
				const claimedCustody = await tx.assetAssignment.updateMany({
					where: {
						id: openCustody.id,
						state: openCustody.state,
						endedAt: null,
						version: openCustody.version
					},
					data: {
						state: 'IN_SERVICE',
						version: { increment: 1 }
					}
				});
				if (claimedCustody.count !== 1) {
					throw new AppError(
						'DUPLICATE_OPERATION',
						'Status alokasi custody berubah secara bersamaan.',
						{ assignmentId: openCustody.id },
						409
					);
				}

				const frozenAccessories = extractFrozenIssueAccessories(
					openCustody.events[0]?.accessories ?? []
				);

				await tx.custodyEvent.create({
					data: {
						assignmentId: openCustody.id,
						kind: 'SERVICE_IN',
						actorId: freshActor.id,
						occurredAt: now,
						locationId: input.serviceInLocationId ?? null,
						ticketId,
						condition: serviceInCondition,
						note: input.serviceInNote?.trim() || null,
						accessories: frozenAccessories as unknown as Prisma.InputJsonValue,
						evidenceId: input.serviceInEvidenceId!,
						damageEvidenceId: serviceInDamageEvidenceId
					}
				});

				await writeAuditLog(tx, {
					actorId: freshActor.id,
					action: 'CUSTODY_SERVICE_IN',
					entityType: 'AssetAssignment',
					entityId: openCustody.id,
					before: { state: openCustody.state },
					after: {
						state: 'IN_SERVICE',
						ticketId,
						evidenceId: input.serviceInEvidenceId
					},
					ip: ip ?? null
				});
			}

			// L5: Asset row lock terakhir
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

			if (clientOpId && requestHash) {
				await recordOperation2C(tx, {
					clientOpId,
					actorId: freshActor.id,
					action: 'MAINTENANCE_START',
					requestHash,
					resultType: 'MaintenanceTicket',
					resultId: ticketId
				});
			}

			const freshTicket = await tx.maintenanceTicket.findUniqueOrThrow({
				where: { id: ticketId },
				include: MAINTENANCE_TICKET_INCLUDE
			});

			await writeAuditLog(tx, {
				actorId: freshActor.id,
				action: 'MAINTENANCE_TICKET_STARTED',
				entityType: 'MaintenanceTicket',
				entityId: ticketId,
				before: { status: 'OPEN' },
				after: {
					status: 'IN_PROGRESS',
					handler: input.handler,
					...service,
					vendorName,
					...(linkedAssignmentId ? { assignmentId: linkedAssignmentId } : {}),
					sentToVendorAt: sentToVendorAt?.toISOString() ?? null,
					expectedDoneAt: freshTicket.expectedDoneAt?.toISOString() ?? null
				},
				ip: ip ?? null
			});

			await writeAuditLog(tx, {
				actorId: freshActor.id,
				action: 'ASSET_STATUS_CHANGED',
				entityType: 'Asset',
				entityId: existing.assetId,
				before: { status: existing.asset.status },
				after: {
					status: 'IN_MAINTENANCE',
					maintenanceTicketId: ticketId,
					handler: input.handler,
					vendorName,
					...(linkedAssignmentId ? { assignmentId: linkedAssignmentId } : {})
				},
				ip: ip ?? null
			});

			return { ticket: freshTicket, idempotentReplay: false, retry: false as const };
		}, DEFAULT_TX_OPTIONS);

		if (shouldRetryLock || txRes.retry) {
			if (attempt === 0) continue;
			throw new AppError(
				'DUPLICATE_OPERATION',
				'Status custody berubah secara bersamaan. Silakan coba lagi.',
				undefined,
				409
			);
		}

		return {
			ticket: serializeMaintenanceTicket(txRes.ticket!),
			...(txRes.idempotentReplay ? { idempotentReplay: true } : {})
		};
	}

	throw new AppError('DUPLICATE_OPERATION', 'Konflik perubahan bersamaan.', undefined, 409);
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
	const clientOpId = input.clientOpId?.trim() || null;
	const requestHash = clientOpId
		? computeOperation2CHash({
				action: 'MAINTENANCE_COMPLETE',
				routeKey: `POST:/api/v1/maintenance-tickets/${ticketId}/complete`,
				payload: input
			})
		: null;

	for (let attempt = 0; attempt < 2; attempt += 1) {
		const preTicket = await prisma.maintenanceTicket.findUnique({
			where: { id: ticketId },
			select: {
				id: true,
				assetId: true,
				assignmentId: true,
				assignment: { select: { id: true, employeeId: true } }
			}
		});
		const preEmployeeId = preTicket?.assignment?.employeeId ?? null;

		let shouldRetryLock = false;
		const txRes = await prisma.$transaction(async (tx) => {
			let freshActor: PolicyUser;
			if (clientOpId && requestHash) {
				const opCheck = await lockAndCheckOperation2C(tx, {
					clientOpId,
					actorId: actor.id,
					allL2UserIds: preEmployeeId ? [preEmployeeId] : [],
					opAction: 'MAINTENANCE_COMPLETE',
					requestHash,
					requiredPolicyActions: [
						{ action: 'maintenance:manage' },
						...(preTicket?.assignmentId ? [{ action: 'custody:service' as const }] : []),
						...(input.outcome === 'RETIRED'
							? [{ action: 'asset:set_terminal_status' as const }]
							: [])
					]
				});
				freshActor = opCheck.freshActor;
				if (opCheck.replay) {
					const replayed = await tx.maintenanceTicket.findUniqueOrThrow({
						where: { id: opCheck.replay.resultId },
						include: MAINTENANCE_TICKET_INCLUDE
					});
					return { ticket: replayed, idempotentReplay: true, retry: false as const };
				}
			} else {
				await lockUsers(tx, preEmployeeId ? [actor.id, preEmployeeId] : [actor.id]);
				const foundActor = await tx.user.findUnique({
					where: { id: actor.id },
					select: { id: true, role: true, isActive: true }
				});
				assertCan(foundActor, 'maintenance:manage');
				if (preTicket?.assignmentId) assertCan(foundActor, 'custody:service');
				if (input.outcome === 'RETIRED') assertCan(foundActor, 'asset:set_terminal_status');
				freshActor = foundActor;
			}

			// L3: ticket(32) -> master(33) -> custody(37)
			await lockTicket(tx, ticketId);

			const existing = await tx.maintenanceTicket.findUnique({
				where: { id: ticketId },
				include: {
					gatePasses: { select: { direction: true } },
					asset: { select: { ...ordinaryAssetSelect, category: true } },
					assignment: true
				}
			});
			if (!existing) {
				throw new AppError('NOT_FOUND', 'Tiket perbaikan tidak ditemukan.');
			}

			if (existing.assignment && existing.assignment.employeeId !== preEmployeeId) {
				shouldRetryLock = true;
				return { ticket: null, idempotentReplay: false, retry: true as const };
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
			}
			if (existing.assignmentId) {
				assertCan(freshActor, 'custody:service');
				await lockCustodies(tx, [existing.assetId]);
			}
			if (existing.vendorId) {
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

			const isCustodyTicket = Boolean(existing.assignmentId);
			const nextAssetStatus =
				input.outcome === 'REPAIRED'
					? isCustodyTicket
						? ('ASSIGNED' as const)
						: ('AVAILABLE' as const)
					: ('RETIRED' as const);

			if (isCustodyTicket) {
				if (!existing.assignment || existing.assignment.state !== 'IN_SERVICE') {
					throw new AppError(
						'INVALID_STATUS_TRANSITION',
						'Status alokasi custody tidak dalam kondisi IN_SERVICE.',
						{ state: existing.assignment?.state ?? null },
						409
					);
				}
				if (input.outcome === 'RETIRED' && !input.decisionRef?.trim()) {
					throw new AppError(
						'VALIDATION_ERROR',
						'Referensi keputusan afkir (decisionRef) wajib diisi untuk menutup alokasi custody aset yang diafkir (§4.2).',
						{ field: 'decisionRef' }
					);
				}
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

			if (isCustodyTicket && existing.assignment) {
				if (input.outcome === 'REPAIRED') {
					const claimedCustody = await tx.assetAssignment.updateMany({
						where: {
							id: existing.assignment.id,
							state: 'IN_SERVICE',
							endedAt: null,
							version: existing.assignment.version
						},
						data: {
							state: 'READY_FOR_HANDOFF',
							version: { increment: 1 }
						}
					});
					if (claimedCustody.count !== 1) {
						throw new AppError(
							'DUPLICATE_OPERATION',
							'Status custody berubah secara bersamaan.',
							{ assignmentId: existing.assignment.id },
							409
						);
					}
				} else {
					const decisionRef = input.decisionRef!.trim();
					const claimedCustody = await tx.assetAssignment.updateMany({
						where: {
							id: existing.assignment.id,
							state: 'IN_SERVICE',
							endedAt: null,
							version: existing.assignment.version
						},
						data: {
							state: 'CLOSED',
							endedAt: now,
							endedById: freshActor.id,
							endReason: 'RETIRED',
							version: { increment: 1 }
						}
					});
					if (claimedCustody.count !== 1) {
						throw new AppError(
							'DUPLICATE_OPERATION',
							'Status custody berubah secara bersamaan.',
							{ assignmentId: existing.assignment.id },
							409
						);
					}

					await tx.custodyEvent.create({
						data: {
							assignmentId: existing.assignment.id,
							kind: 'RETIRED',
							actorId: freshActor.id,
							occurredAt: now,
							ticketId,
							condition: null,
							decisionRef,
							note: trimmedResult,
							accessories: [] as unknown as Prisma.InputJsonValue,
							evidenceId: null,
							damageEvidenceId: null
						}
					});

					await writeAuditLog(tx, {
						actorId: freshActor.id,
						action: 'CUSTODY_RETIRED',
						entityType: 'AssetAssignment',
						entityId: existing.assignment.id,
						before: { state: 'IN_SERVICE', endedAt: null },
						after: {
							state: 'CLOSED',
							endReason: 'RETIRED',
							ticketId,
							decisionRef
						},
						ip: ip ?? null
					});
				}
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

			if (clientOpId && requestHash) {
				await recordOperation2C(tx, {
					clientOpId,
					actorId: freshActor.id,
					action: 'MAINTENANCE_COMPLETE',
					requestHash,
					resultType: 'MaintenanceTicket',
					resultId: ticketId
				});
			}

			const freshTicket = await tx.maintenanceTicket.findUniqueOrThrow({
				where: { id: ticketId },
				include: MAINTENANCE_TICKET_INCLUDE
			});

			await writeAuditLog(tx, {
				actorId: freshActor.id,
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
					nextAssetStatus,
					...(existing.assignmentId ? { assignmentId: existing.assignmentId } : {})
				},
				ip: ip ?? null
			});

			await writeAuditLog(tx, {
				actorId: freshActor.id,
				action: 'ASSET_STATUS_CHANGED',
				entityType: 'Asset',
				entityId: existing.assetId,
				before: { status: 'IN_MAINTENANCE' },
				after: {
					status: nextAssetStatus,
					maintenanceTicketId: ticketId,
					outcome: input.outcome,
					...(existing.assignmentId ? { assignmentId: existing.assignmentId } : {}),
					...(input.outcome === 'REPAIRED'
						? {
								lastMaintenanceAt: now.toISOString(),
								nextMaintenanceAt: nextMaintenanceAt?.toISOString() ?? null
							}
						: {})
				},
				ip: ip ?? null
			});

			return { ticket: freshTicket, idempotentReplay: false, retry: false as const };
		}, DEFAULT_TX_OPTIONS);

		if (shouldRetryLock || txRes.retry) {
			if (attempt === 0) continue;
			throw new AppError(
				'DUPLICATE_OPERATION',
				'Status custody berubah secara bersamaan. Silakan coba lagi.',
				undefined,
				409
			);
		}

		return {
			ticket: serializeMaintenanceTicket(txRes.ticket!),
			...(txRes.idempotentReplay ? { idempotentReplay: true } : {})
		};
	}

	throw new AppError('DUPLICATE_OPERATION', 'Konflik perubahan bersamaan.', undefined, 409);
}
