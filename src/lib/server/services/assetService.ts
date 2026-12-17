import { warrantyWindow } from './cmdbService';
import { ordinaryAssetSelect, mapAssetRecordDto } from '$lib/server/dto';
import { randomBytes, randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import { Prisma, type AssetStatus } from '@prisma/client';
import { prisma } from '$lib/server/db';
import { DEFAULT_TX_OPTIONS, writeAuditLog, type DbTx } from '$lib/server/audit';
import { lockGlobalGuard, lockLoan, trackAssetRowLockInTest } from '$lib/server/locks';
import { assertCan, can, type PolicyUser } from '$lib/server/policy';
import {
	isValidAdminSpecialStatusTransition,
	isValidAssetStatusTransition
} from '$lib/shared/enums';
import { AppError } from '$lib/shared/errors';
import { sha256HexAsync } from '$lib/shared/sha256';
import { supersedePendingHandoversForLoan } from './handoverService';
import type { z } from 'zod';
import type {
	changeAssetStatusSchema,
	createAssetSchema,
	reprintQrSchema,
	updateAssetSchema
} from '$lib/shared/schemas/master';

// BR-23: Isi QR adalah qrToken acak kriptografis, bukan kode berurutan
export function generateRandomQrToken(): string {
	return randomBytes(18).toString('base64url');
}

function rethrowIfAssetUniqueConstraintError(err: unknown): void {
	if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') {
		return;
	}
	const targetText = `${JSON.stringify(err.meta ?? {})} ${err.message}`;
	if (/serial_?number/i.test(targetText)) {
		throw new AppError(
			'VALIDATION_ERROR',
			'Nomor seri tersebut sudah digunakan pada barang lain.',
			{ field: 'serialNumber' }
		);
	}
	if (/qr_?token/i.test(targetText)) {
		throw new AppError(
			'VALIDATION_ERROR',
			'Token QR barang bentrok. Silakan coba simpan kembali.',
			{ field: 'qrToken' }
		);
	}
	throw new AppError('VALIDATION_ERROR', 'Kode barang tersebut sudah digunakan.', {
		field: 'code'
	});
}

export async function generateQrSvg(qrToken: string): Promise<string> {
	return QRCode.toString(qrToken, {
		type: 'svg',
		margin: 1,
		width: 200,
		errorCorrectionLevel: 'M'
	});
}

export async function generateNextAssetCodesBatch(tx: DbTx, count: number): Promise<string[]> {
	if (count <= 0) return [];

	// Kunci advisory tingkat transaksi (L1) satu kali untuk seluruh alokasi kode batch (T-05)
	await lockGlobalGuard(tx, 'asset_code_seq');

	const [existingCodes, totalCount] = await Promise.all([
		tx.asset.findMany({
			where: { code: { startsWith: 'AST-' } },
			select: { code: true }
		}),
		tx.asset.count()
	]);

	const usedCodeSet = new Set<string>();
	let maxNumber = 0;
	for (const row of existingCodes) {
		usedCodeSet.add(row.code.toUpperCase());
		const match = /^AST-(\d+)$/i.exec(row.code);
		if (match) {
			const num = parseInt(match[1], 10);
			if (num > maxNumber) maxNumber = num;
		}
	}

	let candidateNum = Math.max(maxNumber + 1, totalCount + 1);
	const allocated: string[] = [];

	while (allocated.length < count) {
		const candidate = `AST-${String(candidateNum).padStart(4, '0')}`;
		candidateNum += 1;
		if (!usedCodeSet.has(candidate)) {
			usedCodeSet.add(candidate);
			allocated.push(candidate);
		}
	}

	return allocated;
}

export async function generateNextAssetCode(tx: DbTx): Promise<string> {
	const [code] = await generateNextAssetCodesBatch(tx, 1);
	return code;
}

export function computeAllowedActionsForAsset(
	user: PolicyUser,
	asset: { status: AssetStatus },
	activeBorrowerId: string | null
): string[] {
	const actions: string[] = [];
	if (asset.status === 'AVAILABLE' && can(user, 'loan:create')) {
		actions.push('BORROW');
	}
	if (
		asset.status === 'BORROWED' &&
		activeBorrowerId &&
		can(user, 'loan:return', { borrowerId: activeBorrowerId })
	) {
		actions.push('RETURN');
	}
	if (
		asset.status === 'BORROWED' &&
		activeBorrowerId &&
		can(user, 'handover:confirm', { borrowerId: activeBorrowerId })
	) {
		actions.push('HANDOVER');
	}
	return actions;
}

export async function listAssets(
	actor: PolicyUser | null | undefined,
	params: {
		page?: number;
		pageSize?: number;
		status?: AssetStatus;
		warrantyDays?: number;
		categoryId?: string;
		homeLocationId?: string;
		search?: string;
	} = {}
) {
	assertCan(actor, 'asset:read');

	const page = Math.max(1, params.page ?? 1);
	const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 20));
	const skip = (page - 1) * pageSize;

	if (params.warrantyDays !== undefined) assertCan(actor, 'cmdb:read');
	const q = params.search?.trim();
	const where: Prisma.AssetWhereInput = {
		...(params.warrantyDays !== undefined
			? {
					warrantyExpiresAt: warrantyWindow(new Date(), params.warrantyDays),
					AND: { status: { not: 'RETIRED' as const } }
				}
			: {}),
		...(params.status ? { status: params.status } : {}),
		...(params.categoryId ? { categoryId: params.categoryId } : {}),
		...(params.homeLocationId ? { homeLocationId: params.homeLocationId } : {}),
		...(q
			? {
					OR: [
						{ code: { contains: q, mode: 'insensitive' } },
						{ name: { contains: q, mode: 'insensitive' } },
						{ serialNumber: { contains: q, mode: 'insensitive' } }
					]
				}
			: {})
	};

	const [total, assets] = await Promise.all([
		prisma.asset.count({ where }),
		prisma.asset.findMany({
			where,
			orderBy: [{ createdAt: 'desc' }],
			skip,
			take: pageSize,
			select: {
				...ordinaryAssetSelect,
				category: true,
				homeLocation: true,
				accessories: true,
				tickets: {
					where: { status: { in: ['IN_PROGRESS', 'OPEN'] } },
					orderBy: [{ status: 'desc' }, { openedAt: 'desc' }],
					take: 1
				},
				loanItems: {
					where: { returnedAt: null },
					take: 1,
					include: {
						accessoryChecks: true,
						loan: {
							include: {
								borrower: {
									select: { id: true, name: true, email: true }
								}
							}
						}
					}
				}
			}
		})
	]);

	const items = await Promise.all(
		assets.map(async (a) => {
			const activeLoanItem = a.loanItems[0] ?? null;
			const activeMaint = a.status === 'IN_MAINTENANCE' ? (a.tickets[0] ?? null) : null;
			return {
				id: a.id,
				code: a.code,
				qrToken: a.qrToken,
				qrTokenHash: await sha256HexAsync(a.qrToken),
				name: a.name,
				status: a.status,
				serialNumber: a.serialNumber,
				photoUrl: a.photoUrl,
				purchasedAt: a.purchasedAt,
				notes: a.notes,
				lastMaintenanceAt: a.lastMaintenanceAt,
				nextMaintenanceAt: a.nextMaintenanceAt,
				version: a.version,
				category: a.category,
				homeLocation: a.homeLocation,
				accessories: a.accessories,
				currentHolder: activeLoanItem?.loan.borrower.name ?? null,
				activeMaintenance: activeMaint
					? {
							kind: activeMaint.kind,
							status: activeMaint.status,
							expectedDoneAt: activeMaint.expectedDoneAt?.toISOString() ?? null,
							...(can(actor, 'maintenance:read')
								? {
										id: activeMaint.id,
										handler: activeMaint.handler,
										vendorName: activeMaint.vendorName,
										sentToVendorAt: activeMaint.sentToVendorAt?.toISOString() ?? null,
										problem: activeMaint.problem
									}
								: {})
						}
					: null,
				activeLoanItem:
					activeLoanItem && activeLoanItem.loan.status === 'ACTIVE'
						? {
								id: activeLoanItem.id,
								loanId: activeLoanItem.loanId,
								borrowerId: activeLoanItem.loan.borrowerId,
								purpose: activeLoanItem.loan.purpose,
								expectedReturnAt: activeLoanItem.loan.expectedReturnAt.toISOString(),
								accessoryChecks: activeLoanItem.accessoryChecks
							}
						: null,
				createdAt: a.createdAt,
				updatedAt: a.updatedAt
			};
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

export async function getAssetDetail(actor: PolicyUser | null | undefined, id: string) {
	assertCan(actor, 'asset:read');
	const isAdmin = actor.role === 'ADMIN';

	const asset = await prisma.asset.findUnique({
		where: { id },
		select: {
			...ordinaryAssetSelect,
			category: true,
			homeLocation: true,
			accessories: true,
			loanItems: isAdmin
				? {
						orderBy: { loan: { createdAt: 'desc' } },
						take: 10,
						include: {
							loan: {
								include: {
									borrower: {
										select: { id: true, name: true, email: true }
									}
								}
							}
						}
					}
				: {
						where: { returnedAt: null },
						take: 1,
						include: {
							loan: {
								include: {
									borrower: {
										select: { id: true, name: true }
									}
								}
							}
						}
					}
		}
	});

	if (!asset) {
		throw new AppError('NOT_FOUND', 'Barang tidak ditemukan.');
	}

	const activeLoanItem = asset.loanItems.find((li) => li.returnedAt === null) ?? null;
	const qrTokenHash = await sha256HexAsync(asset.qrToken);
	const { qrToken: rawQrToken, loanItems: fullLoanItems, ...safeAsset } = asset;

	return {
		asset: {
			...safeAsset,
			qrTokenHash,
			currentHolder: activeLoanItem?.loan.borrower.name ?? null,
			...(isAdmin
				? {
						qrToken: rawQrToken,
						qrSvg: await generateQrSvg(rawQrToken),
						loanItems: fullLoanItems
					}
				: {})
		},
		allowedActions: computeAllowedActionsForAsset(
			actor,
			asset,
			activeLoanItem?.loan.borrowerId ?? null
		)
	};
}

export async function getAssetScanInfo(
	actor: PolicyUser | null | undefined,
	lookup: { qrToken?: string; code?: string }
) {
	assertCan(actor, 'asset:read');

	const scanInclude = {
		...ordinaryAssetSelect,
		category: true,
		homeLocation: true,
		accessories: true,
		tickets: {
			where: { status: { in: ['IN_PROGRESS', 'OPEN'] as ('IN_PROGRESS' | 'OPEN')[] } },
			orderBy: [{ status: 'desc' as const }, { openedAt: 'desc' as const }],
			take: 1
		},
		loanItems: {
			where: { returnedAt: null },
			take: 1,
			include: {
				accessoryChecks: true,
				loan: {
					include: {
						borrower: { select: { id: true, name: true, email: true } }
					}
				}
			}
		}
	};

	const asset = lookup.qrToken
		? await prisma.asset.findUnique({
				where: { qrToken: lookup.qrToken },
				select: scanInclude
			})
		: await prisma.asset.findFirst({
				where: {
					OR: [
						{ code: { equals: lookup.code?.trim() ?? '', mode: 'insensitive' } },
						{ serialNumber: { equals: lookup.code?.trim() ?? '', mode: 'insensitive' } }
					]
				},
				select: scanInclude
			});

	if (!asset) {
		throw new AppError('NOT_FOUND', 'Barang tidak ditemukan.');
	}

	const activeLoanItem = asset.loanItems[0] ?? null;
	const activeMaintTicket = asset.status === 'IN_MAINTENANCE' ? (asset.tickets[0] ?? null) : null;
	const canSeeActiveLoanItem =
		actor.role === 'ADMIN' ||
		actor.role === 'OFFICER' ||
		activeLoanItem?.loan.borrowerId === actor.id;

	// Format respons Bagian 11.3 & Bagian 7.5 PROJECT_SPEC.md
	return {
		asset: {
			id: asset.id,
			code: asset.code,
			...(actor.role === 'ADMIN' ? { qrToken: asset.qrToken } : {}),
			qrTokenHash: await sha256HexAsync(asset.qrToken),
			name: asset.name,
			status: asset.status,
			photoUrl: asset.photoUrl,
			serialNumber: asset.serialNumber,
			notes: asset.notes,
			category: {
				id: asset.category.id,
				name: asset.category.name,
				requiresApproval: asset.category.requiresApproval
			},
			homeLocation: asset.homeLocation
				? {
						id: asset.homeLocation.id,
						name: asset.homeLocation.name
					}
				: null,
			accessories: asset.accessories
		},
		allowedActions: computeAllowedActionsForAsset(
			actor,
			asset,
			activeLoanItem?.loan.borrowerId ?? null
		),
		currentHolder: activeLoanItem?.loan.borrower.name ?? null,
		requiresApproval: asset.category.requiresApproval,
		activeMaintenance: activeMaintTicket
			? {
					kind: activeMaintTicket.kind,
					status: activeMaintTicket.status,
					expectedDoneAt: activeMaintTicket.expectedDoneAt,
					...(can(actor, 'maintenance:read')
						? {
								id: activeMaintTicket.id,
								handler: activeMaintTicket.handler,
								vendorName: activeMaintTicket.vendorName,
								sentToVendorAt: activeMaintTicket.sentToVendorAt,
								returnedFromVendorAt: activeMaintTicket.returnedFromVendorAt,
								problem: activeMaintTicket.problem
							}
						: {})
				}
			: null,
		activeLoanItem:
			activeLoanItem && canSeeActiveLoanItem
				? {
						id: activeLoanItem.id,
						loanId: activeLoanItem.loanId,
						borrowerId: activeLoanItem.loan.borrowerId,
						purpose: activeLoanItem.loan.purpose,
						expectedReturnAt: activeLoanItem.loan.expectedReturnAt,
						accessoryChecks: activeLoanItem.accessoryChecks
					}
				: null
	};
}

export async function createAsset(
	actor: PolicyUser | null | undefined,
	input: z.infer<typeof createAssetSchema>,
	ip?: string
) {
	assertCan(actor, 'master:manage');
	const adminActor = actor;

	const category = await prisma.category.findUnique({ where: { id: input.categoryId } });
	if (!category) {
		throw new AppError('VALIDATION_ERROR', 'Kategori tidak ditemukan.', { field: 'categoryId' });
	}

	if (input.homeLocationId) {
		const loc = await prisma.location.findUnique({ where: { id: input.homeLocationId } });
		if (!loc || !loc.isActive) {
			throw new AppError(
				'VALIDATION_ERROR',
				loc
					? 'Lokasi sudah dinonaktifkan dan tidak dapat digunakan untuk penempatan barang.'
					: 'Lokasi tidak ditemukan.',
				{
					field: 'homeLocationId'
				}
			);
		}
	}

	const normalizedSerialNumber = input.serialNumber?.trim() || null;
	const purchasedAtDate = input.purchasedAt ? new Date(input.purchasedAt) : null;
	const nextMaintenanceAt = category.maintenanceIntervalDays
		? new Date(Date.now() + category.maintenanceIntervalDays * 86400_000)
		: null;

	let created;
	try {
		created = await prisma.$transaction(async (tx) => {
			const code = input.code ? input.code.trim().toUpperCase() : await generateNextAssetCode(tx);

			if (input.code) {
				const existingCode = await tx.asset.findFirst({
					where: { code: { equals: code, mode: 'insensitive' } }
				});
				if (existingCode) {
					throw new AppError('VALIDATION_ERROR', `Kode barang ${code} sudah digunakan.`, {
						field: 'code'
					});
				}
			}

			if (normalizedSerialNumber) {
				const existingSn = await tx.asset.findFirst({
					where: {
						serialNumber: { equals: normalizedSerialNumber, mode: 'insensitive' }
					},
					select: { id: true, code: true }
				});
				if (existingSn) {
					throw new AppError(
						'VALIDATION_ERROR',
						`Nomor seri "${normalizedSerialNumber}" sudah digunakan pada barang ${existingSn.code}.`,
						{ field: 'serialNumber', existingAssetCode: existingSn.code }
					);
				}
			}

			const qrToken = generateRandomQrToken();

			const asset = await tx.asset.create({
				data: {
					code,
					qrToken,
					name: input.name.trim(),
					categoryId: input.categoryId,
					serialNumber: normalizedSerialNumber,
					status: 'AVAILABLE',
					homeLocationId: input.homeLocationId ?? null,
					photoUrl: input.photoUrl?.trim() || null,
					purchasedAt: purchasedAtDate,
					notes: input.notes?.trim() || null,
					nextMaintenanceAt,
					...(input.accessories && input.accessories.length > 0
						? {
								accessories: {
									create: input.accessories.map((acc) => ({
										name: acc.name.trim(),
										quantity: acc.quantity ?? 1
									}))
								}
							}
						: {})
				},
				select: { ...ordinaryAssetSelect, category: true, homeLocation: true, accessories: true }
			});

			await writeAuditLog(tx, {
				actorId: adminActor.id,
				action: 'ASSET_CREATED',
				entityType: 'Asset',
				entityId: asset.id,
				after: {
					id: asset.id,
					code: asset.code,
					name: asset.name,
					categoryId: asset.categoryId,
					serialNumber: asset.serialNumber,
					status: asset.status
				},
				ip: ip ?? null
			});

			return asset;
		}, DEFAULT_TX_OPTIONS);
	} catch (err) {
		rethrowIfAssetUniqueConstraintError(err);
		throw err;
	}

	return { asset: mapAssetRecordDto(actor, created) };
}

export async function updateAsset(
	actor: PolicyUser | null | undefined,
	id: string,
	input: z.infer<typeof updateAssetSchema>,
	ip?: string
) {
	assertCan(actor, 'master:manage');
	const adminActor = actor;

	const existing = await prisma.asset.findUnique({
		where: { id },
		select: { ...ordinaryAssetSelect, accessories: true }
	});
	if (!existing) {
		throw new AppError('NOT_FOUND', 'Barang tidak ditemukan.');
	}

	if (input.version !== undefined && input.version !== existing.version) {
		throw new AppError(
			'VALIDATION_ERROR',
			'Data barang telah berubah oleh pengguna lain. Muat ulang halaman dan coba lagi.',
			{ expectedVersion: existing.version, receivedVersion: input.version },
			409
		);
	}

	if (input.categoryId) {
		const cat = await prisma.category.findUnique({ where: { id: input.categoryId } });
		if (!cat) {
			throw new AppError('VALIDATION_ERROR', 'Kategori tidak ditemukan.', { field: 'categoryId' });
		}
	}

	if (input.homeLocationId) {
		const loc = await prisma.location.findUnique({ where: { id: input.homeLocationId } });
		if (!loc || !loc.isActive) {
			throw new AppError(
				'VALIDATION_ERROR',
				loc
					? 'Lokasi sudah dinonaktifkan dan tidak dapat digunakan untuk penempatan barang.'
					: 'Lokasi tidak ditemukan.',
				{
					field: 'homeLocationId'
				}
			);
		}
	}

	const normalizedSerialNumber =
		input.serialNumber !== undefined ? input.serialNumber?.trim() || null : undefined;
	const expectedVersion = input.version ?? existing.version;

	const updated = await prisma
		.$transaction(async (tx) => {
			if (normalizedSerialNumber) {
				const existingSn = await tx.asset.findFirst({
					where: {
						id: { not: id },
						serialNumber: { equals: normalizedSerialNumber, mode: 'insensitive' }
					},
					select: { id: true, code: true }
				});
				if (existingSn) {
					throw new AppError(
						'VALIDATION_ERROR',
						`Nomor seri "${normalizedSerialNumber}" sudah digunakan pada barang ${existingSn.code}.`,
						{ field: 'serialNumber', existingAssetCode: existingSn.code }
					);
				}
			}

			// Klaim atomik optimistic locking berdasarkan id + version di dalam transaksi (#4)
			const claimed = await tx.asset.updateMany({
				where: {
					id,
					version: expectedVersion
				},
				data: {
					...(input.name !== undefined ? { name: input.name.trim() } : {}),
					...(input.categoryId !== undefined ? { categoryId: input.categoryId } : {}),
					...(normalizedSerialNumber !== undefined ? { serialNumber: normalizedSerialNumber } : {}),
					...(input.homeLocationId !== undefined ? { homeLocationId: input.homeLocationId } : {}),
					...(input.photoUrl !== undefined ? { photoUrl: input.photoUrl?.trim() || null } : {}),
					...(input.purchasedAt !== undefined
						? { purchasedAt: input.purchasedAt ? new Date(input.purchasedAt) : null }
						: {}),
					...(input.notes !== undefined ? { notes: input.notes?.trim() || null } : {}),
					version: { increment: 1 }
				}
			});

			if (claimed.count === 0) {
				throw new AppError(
					'VALIDATION_ERROR',
					'Data barang telah berubah oleh pengguna lain. Muat ulang halaman dan coba lagi.',
					{ expectedVersion, receivedVersion: input.version ?? existing.version },
					409
				);
			}

			if (input.accessories !== undefined) {
				await tx.accessoryTemplate.deleteMany({ where: { assetId: id } });
				if (input.accessories.length > 0) {
					await tx.accessoryTemplate.createMany({
						data: input.accessories.map((acc) => ({
							assetId: id,
							name: acc.name.trim(),
							quantity: acc.quantity ?? 1
						}))
					});
				}
			}

			const asset = await tx.asset.findUniqueOrThrow({
				where: { id },
				select: { ...ordinaryAssetSelect, category: true, homeLocation: true, accessories: true }
			});

			await writeAuditLog(tx, {
				actorId: adminActor.id,
				action: 'ASSET_UPDATED',
				entityType: 'Asset',
				entityId: asset.id,
				before: {
					name: existing.name,
					categoryId: existing.categoryId,
					serialNumber: existing.serialNumber,
					homeLocationId: existing.homeLocationId,
					notes: existing.notes,
					version: existing.version
				},
				after: {
					name: asset.name,
					categoryId: asset.categoryId,
					serialNumber: asset.serialNumber,
					homeLocationId: asset.homeLocationId,
					notes: asset.notes,
					version: asset.version
				},
				ip: ip ?? null
			});

			if (existing.purchasedAt?.getTime() !== asset.purchasedAt?.getTime()) {
				await writeAuditLog(tx, {
					actorId: adminActor.id,
					action: 'ASSET_PURCHASE_CHANGED',
					entityType: 'Asset',
					entityId: id,
					before: {
						version: existing.version,
						purchasedAt: existing.purchasedAt?.toISOString() ?? null
					},
					after: { version: asset.version, purchasedAt: asset.purchasedAt?.toISOString() ?? null },
					ip
				});
			}
			return asset;
		}, DEFAULT_TX_OPTIONS)
		.catch((err) => {
			rethrowIfAssetUniqueConstraintError(err);
			throw err;
		});

	return { asset: mapAssetRecordDto(actor, updated) };
}

export async function changeAssetSpecialStatus(
	actor: PolicyUser | null | undefined,
	id: string,
	input: z.infer<typeof changeAssetStatusSchema>,
	ip?: string
) {
	// BR-11: Hanya ADMIN yang boleh menetapkan status khusus (LOST, RETIRED, AVAILABLE dari LOST/DAMAGED)
	assertCan(actor, 'asset:set_terminal_status');
	const adminActor = actor;

	const existing = await prisma.asset.findUnique({ where: { id } });
	if (!existing) {
		throw new AppError('NOT_FOUND', 'Barang tidak ditemukan.');
	}

	if (
		!isValidAssetStatusTransition(existing.status, input.status) ||
		!isValidAdminSpecialStatusTransition(existing.status, input.status)
	) {
		const guidance =
			existing.status === 'BORROWED' && input.status === 'AVAILABLE'
				? ' Barang yang sedang dipinjam wajib diproses lewat alur pengembalian agar catatan peminjaman ditutup dengan benar.'
				: existing.status === 'PENDING_APPROVAL'
					? ' Barang yang menunggu persetujuan wajib disetujui atau ditolak melalui menu Peminjaman.'
					: existing.status === 'ASSIGNED'
						? ' Barang dalam alokasi tetap karyawan (ASSIGNED) wajib diproses melalui menu Custody / BAST.'
						: '';
		throw new AppError(
			'INVALID_STATUS_TRANSITION',
			`Perubahan status khusus dari ${existing.status} ke ${input.status} tidak diizinkan.${guidance}`,
			{ from: existing.status, to: input.status }
		);
	}

	const trimmedNote = input.note.trim();
	const now = new Date();

	const updated = await prisma
		.$transaction(async (tx) => {
			// Bila barang sedang BORROWED, ambil kunci L3 (loanId ASC) SEBELUM menyentuh L5 (Asset) agar bebas deadlock dengan returnLoanItem / handover
			if (existing.status === 'BORROWED') {
				const openItems = await tx.loanItem.findMany({
					where: { assetId: id, returnedAt: null },
					select: { loanId: true }
				});
				const distinctLoanIds = Array.from(new Set(openItems.map((i) => i.loanId))).sort((a, b) =>
					a < b ? -1 : a > b ? 1 : 0
				);
				for (const activeLoanId of distinctLoanIds) {
					await lockLoan(tx, activeLoanId);
				}
			}

			// 2C-1 §4.2: Tolak bypass perubahan status khusus melalui endpoint lama bila barang memiliki AssetAssignment terbuka (termasuk saat IN_SERVICE)
			const openCustodyCount = await tx.assetAssignment.count({
				where: { assetId: id, endedAt: null }
			});
			if (openCustodyCount > 0) {
				throw new AppError(
					'INVALID_STATUS_TRANSITION',
					'Barang memiliki alokasi tetap karyawan (custody) aktif dan tidak dapat diubah lewat endpoint status khusus. Gunakan alur Custody / BAST atau penyelesaian tiket servis.',
					{ assetId: id, status: existing.status },
					409
				);
			}

			// Klaim atomik status + version untuk mencegah balapan transisi status khusus (L5)
			trackAssetRowLockInTest(tx, id);
			const claimed = await tx.asset.updateMany({
				where: {
					id,
					status: existing.status,
					version: existing.version
				},
				data: {
					status: input.status,
					version: { increment: 1 }
				}
			});

			if (claimed.count === 0) {
				throw new AppError(
					'INVALID_STATUS_TRANSITION',
					'Status atau versi barang telah berubah oleh proses lain. Muat ulang halaman dan coba lagi.',
					{
						assetId: id,
						expectedStatus: existing.status,
						expectedVersion: existing.version
					},
					409
				);
			}

			const asset = await tx.asset.findUniqueOrThrow({
				where: { id },
				select: ordinaryAssetSelect
			});

			let closedLoanItemId: string | null = null;
			let completedLoanId: string | null = null;

			// Bila barang BORROWED dinyatakan LOST oleh Admin, tutup LoanItem aktif dalam transaksi yang sama:
			// - returnedAt diisi waktu penetapan LOST agar partial unique index one_active_loan_per_asset dilepas
			// - returnCondition dibiarkan null (barang tidak dikembalikan fisik dalam kondisi NORMAL/DAMAGED)
			// - damageNote mencatat alasan penetapan LOST oleh Admin
			// - Loan induk diselesaikan (COMPLETED) bila tidak ada lagi LoanItem lain yang masih keluar
			if (existing.status === 'BORROWED' && input.status === 'LOST') {
				const activeLoanItems = await tx.loanItem.findMany({
					where: {
						assetId: id,
						returnedAt: null
					}
				});

				for (const activeItem of activeLoanItems) {
					const lostNote = `[Dinyatakan HILANG oleh Admin] ${trimmedNote}`;
					const nextDamageNote = activeItem.damageNote
						? `${activeItem.damageNote} | ${lostNote}`
						: lostNote;

					const itemClaim = await tx.loanItem.updateMany({
						where: {
							id: activeItem.id,
							returnedAt: null
						},
						data: {
							returnedAt: now,
							returnCondition: null,
							damageNote: nextDamageNote
						}
					});

					if (itemClaim.count > 0) {
						closedLoanItemId = activeItem.id;

						await writeAuditLog(tx, {
							actorId: adminActor.id,
							action: 'LOAN_ITEM_CLOSED_AS_LOST',
							entityType: 'LoanItem',
							entityId: activeItem.id,
							before: {
								returnedAt: null,
								returnCondition: activeItem.returnCondition,
								damageNote: activeItem.damageNote
							},
							after: {
								returnedAt: now.toISOString(),
								returnCondition: null,
								damageNote: nextDamageNote,
								assetId: id,
								loanId: activeItem.loanId
							},
							ip: ip ?? null
						});

						const remainingOpenItems = await tx.loanItem.count({
							where: {
								loanId: activeItem.loanId,
								returnedAt: null
							}
						});

						if (remainingOpenItems === 0) {
							const loanClaim = await tx.loan.updateMany({
								where: {
									id: activeItem.loanId,
									status: 'ACTIVE'
								},
								data: {
									status: 'COMPLETED',
									completedAt: now
								}
							});

							if (loanClaim.count > 0) {
								completedLoanId = activeItem.loanId;

								await writeAuditLog(tx, {
									actorId: adminActor.id,
									action: 'LOAN_COMPLETED',
									entityType: 'Loan',
									entityId: activeItem.loanId,
									before: { status: 'ACTIVE', completedAt: null },
									after: {
										status: 'COMPLETED',
										completedAt: now.toISOString(),
										reason: 'COMPLETED_ON_ASSET_DECLARED_LOST',
										closedLoanItemId: activeItem.id,
										assetId: id
									},
									ip: ip ?? null
								});

								await supersedePendingHandoversForLoan(tx, {
									loanId: activeItem.loanId,
									actorId: adminActor.id,
									reason: 'LOAN_COMPLETED_ON_ASSET_DECLARED_LOST',
									ip: ip ?? null
								});
							}
						}
					}
				}
			}

			await writeAuditLog(tx, {
				actorId: adminActor.id,
				action: 'ASSET_STATUS_CHANGED',
				entityType: 'Asset',
				entityId: asset.id,
				before: { status: existing.status, version: existing.version },
				after: {
					status: asset.status,
					version: asset.version,
					note: trimmedNote,
					...(closedLoanItemId ? { closedLoanItemId } : {}),
					...(completedLoanId ? { completedLoanId } : {})
				},
				ip: ip ?? null
			});

			return asset;
		}, DEFAULT_TX_OPTIONS)
		.catch((err) => {
			rethrowIfAssetUniqueConstraintError(err);
			throw err;
		});

	return { asset: mapAssetRecordDto(actor, updated) };
}

export async function reprintAssetQr(
	actor: PolicyUser | null | undefined,
	id: string,
	input: z.infer<typeof reprintQrSchema>,
	ip?: string
) {
	assertCan(actor, 'master:manage');
	const adminActor = actor;

	const existing = await prisma.asset.findUnique({
		where: { id },
		select: { ...ordinaryAssetSelect, category: true, homeLocation: true }
	});
	if (!existing) {
		throw new AppError('NOT_FOUND', 'Barang tidak ditemukan.');
	}

	const newQrToken = input.rotateToken ? generateRandomQrToken() : existing.qrToken;

	const updated = await prisma.$transaction(async (tx) => {
		const asset = input.rotateToken
			? await tx.asset.update({
					where: { id },
					data: { qrToken: newQrToken, version: { increment: 1 } },
					select: { ...ordinaryAssetSelect, category: true, homeLocation: true }
				})
			: existing;

		await writeAuditLog(tx, {
			actorId: adminActor.id,
			action: 'ASSET_QR_REPRINTED',
			entityType: 'Asset',
			entityId: existing.id,
			before: { qrTokenRotated: false },
			after: {
				code: asset.code,
				qrTokenRotated: Boolean(input.rotateToken),
				reason: input.reason ?? 'Cetak label QR'
			},
			ip: ip ?? null
		});

		return asset;
	});

	const qrSvg = await generateQrSvg(updated.qrToken);

	return {
		asset: {
			id: updated.id,
			code: updated.code,
			name: updated.name,
			qrToken: updated.qrToken,
			categoryName: updated.category.name,
			locationName: updated.homeLocation?.name ?? null
		},
		qrSvg
	};
}

function parseCsvLine(line: string, delimiter: string): string[] {
	const result: string[] = [];
	let current = '';
	let inQuotes = false;

	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (ch === '"') {
			if (inQuotes && line[i + 1] === '"') {
				current += '"';
				i++;
			} else {
				inQuotes = !inQuotes;
			}
		} else if (ch === delimiter && !inQuotes) {
			result.push(current.trim());
			current = '';
		} else {
			current += ch;
		}
	}
	result.push(current.trim());
	return result;
}

export interface CsvImportRowPreview {
	rowNumber: number;
	name: string;
	category: string;
	categoryId: string | null;
	serialNumber: string | null;
	homeLocation: string | null;
	homeLocationId: string | null;
	purchasedAt: string | null;
	notes: string | null;
	status: 'VALID' | 'DUPLICATE_SKIPPED' | 'ERROR';
	reason?: string;
}

export async function importAssetsFromCsv(
	actor: PolicyUser | null | undefined,
	params: { csvText: string; mode: 'preview' | 'commit' },
	ip?: string
) {
	assertCan(actor, 'master:manage');
	const adminActor = actor;

	const rawLines = params.csvText
		.replace(/\r\n/g, '\n')
		.replace(/\r/g, '\n')
		.split('\n')
		.map((l) => l.trim())
		.filter((l) => l.length > 0);

	if (rawLines.length < 2) {
		throw new AppError(
			'VALIDATION_ERROR',
			'CSV harus memiliki baris header dan minimal 1 baris data.'
		);
	}

	const headerLine = rawLines[0];
	const delimiter = headerLine.includes(';') && !headerLine.includes(',') ? ';' : ',';
	const headers = parseCsvLine(headerLine, delimiter).map((h) =>
		h.toLowerCase().replace(/[^a-z0-9_]/g, '')
	);

	const colIndex = {
		name: headers.findIndex((h) => ['name', 'nama', 'namabarang'].includes(h)),
		category: headers.findIndex((h) => ['category', 'kategori'].includes(h)),
		serialNumber: headers.findIndex((h) =>
			['serialnumber', 'nomorseri', 'sn', 'serial'].includes(h)
		),
		homeLocation: headers.findIndex((h) =>
			['homelocation', 'location', 'lokasi', 'lokasiawal'].includes(h)
		),
		purchasedAt: headers.findIndex((h) => ['purchasedat', 'tanggalbeli', 'tglbeli'].includes(h)),
		notes: headers.findIndex((h) => ['notes', 'catatan', 'keterangan'].includes(h))
	};

	if (colIndex.name === -1 || colIndex.category === -1) {
		throw new AppError(
			'VALIDATION_ERROR',
			'Header CSV wajib memuat minimal kolom "name" (atau "nama") dan "category" (atau "kategori").'
		);
	}

	const [categories, locations, existingSerialAssets] = await Promise.all([
		prisma.category.findMany(),
		prisma.location.findMany(),
		prisma.asset.findMany({
			where: { serialNumber: { not: null } },
			select: { serialNumber: true, code: true }
		})
	]);

	const categoryMap = new Map(categories.map((c) => [c.name.trim().toLowerCase(), c]));
	const locationMap = new Map(locations.map((l) => [l.name.trim().toLowerCase(), l]));
	const existingSerials = new Set(
		existingSerialAssets
			.map((a) => a.serialNumber?.trim().toLowerCase())
			.filter((s): s is string => Boolean(s))
	);
	const seenSerialsInFile = new Set<string>();

	const previewRows: CsvImportRowPreview[] = [];
	const errors: { rowNumber: number; reason: string; raw: string }[] = [];

	for (let i = 1; i < rawLines.length; i++) {
		const rowNumber = i + 1;
		const raw = rawLines[i];
		const cols = parseCsvLine(raw, delimiter);

		const name = (cols[colIndex.name] ?? '').trim();
		const categoryName = (cols[colIndex.category] ?? '').trim();
		const serialNumber =
			colIndex.serialNumber >= 0 ? (cols[colIndex.serialNumber] ?? '').trim() || null : null;
		const homeLocationName =
			colIndex.homeLocation >= 0 ? (cols[colIndex.homeLocation] ?? '').trim() || null : null;
		const purchasedAtRaw =
			colIndex.purchasedAt >= 0 ? (cols[colIndex.purchasedAt] ?? '').trim() || null : null;
		const notes = colIndex.notes >= 0 ? (cols[colIndex.notes] ?? '').trim() || null : null;

		const rowReasons: string[] = [];
		if (name.length < 2) {
			rowReasons.push('Nama barang wajib diisi (minimal 2 karakter).');
		}

		const matchedCategory = categoryName
			? (categoryMap.get(categoryName.toLowerCase()) ?? null)
			: null;
		if (!matchedCategory) {
			rowReasons.push(
				`Kategori "${categoryName || '(kosong)'}" tidak ditemukan di master kategori.`
			);
		}

		let matchedLocationId: string | null = null;
		if (homeLocationName) {
			const matchedLocation = locationMap.get(homeLocationName.toLowerCase()) ?? null;
			if (!matchedLocation) {
				rowReasons.push(`Lokasi "${homeLocationName}" tidak ditemukan di master lokasi.`);
			} else if (!matchedLocation.isActive) {
				rowReasons.push(`Lokasi "${homeLocationName}" sudah dinonaktifkan.`);
			} else {
				matchedLocationId = matchedLocation.id;
			}
		}

		let parsedPurchasedAt: string | null = null;
		if (purchasedAtRaw) {
			const d = new Date(purchasedAtRaw);
			if (isNaN(d.getTime())) {
				rowReasons.push(
					`Format tanggal beli "${purchasedAtRaw}" tidak valid (gunakan YYYY-MM-DD).`
				);
			} else {
				parsedPurchasedAt = d.toISOString();
			}
		}

		if (rowReasons.length > 0) {
			const reason = rowReasons.join(' ');
			errors.push({ rowNumber, reason, raw });
			previewRows.push({
				rowNumber,
				name,
				category: categoryName,
				categoryId: matchedCategory?.id ?? null,
				serialNumber,
				homeLocation: homeLocationName,
				homeLocationId: matchedLocationId,
				purchasedAt: parsedPurchasedAt,
				notes,
				status: 'ERROR',
				reason
			});
			continue;
		}

		// Bagian 18: Impor harus idempoten terhadap baris yang sama (cocokkan berdasarkan nomor seri bila ada)
		if (serialNumber) {
			const normSn = serialNumber.toLowerCase();
			if (existingSerials.has(normSn) || seenSerialsInFile.has(normSn)) {
				previewRows.push({
					rowNumber,
					name,
					category: categoryName,
					categoryId: matchedCategory!.id,
					serialNumber,
					homeLocation: homeLocationName,
					homeLocationId: matchedLocationId,
					purchasedAt: parsedPurchasedAt,
					notes,
					status: 'DUPLICATE_SKIPPED',
					reason: `Nomor seri "${serialNumber}" sudah terdaftar (dilewati secara idempoten).`
				});
				continue;
			}
			seenSerialsInFile.add(normSn);
		}

		previewRows.push({
			rowNumber,
			name,
			category: categoryName,
			categoryId: matchedCategory!.id,
			serialNumber,
			homeLocation: homeLocationName,
			homeLocationId: matchedLocationId,
			purchasedAt: parsedPurchasedAt,
			notes,
			status: 'VALID'
		});
	}

	const validRows = previewRows.filter((r) => r.status === 'VALID');
	const skippedRows = previewRows.filter((r) => r.status === 'DUPLICATE_SKIPPED');

	if (params.mode === 'preview') {
		return {
			mode: 'preview' as const,
			totalRows: previewRows.length,
			validCount: validRows.length,
			skippedDuplicateCount: skippedRows.length,
			failedCount: errors.length,
			createdCount: 0,
			previewRows,
			errors
		};
	}

	// Mode commit: alokasikan seluruh kode AST-XXXX satu kali di memori dan tulis batch secara transaksional + AuditLog (T-05)
	const CSV_IMPORT_TX_OPTIONS = {
		maxWait: DEFAULT_TX_OPTIONS.maxWait,
		timeout: 60_000
	} as const;
	const IMPORT_BATCH_CHUNK_SIZE = 100;

	const createdAssets = await prisma
		.$transaction(async (tx) => {
			const allocatedCodes = await generateNextAssetCodesBatch(tx, validRows.length);
			const categoryMapById = new Map(categories.map((c) => [c.id, c]));
			const nowMs = Date.now();

			const preparedAssets = validRows.map((row, idx) => {
				const cat = categoryMapById.get(row.categoryId!);
				const nextMaintenanceAt = cat?.maintenanceIntervalDays
					? new Date(nowMs + cat.maintenanceIntervalDays * 86400_000)
					: null;

				return {
					rowNumber: row.rowNumber,
					data: {
						id: randomUUID(),
						code: allocatedCodes[idx],
						qrToken: generateRandomQrToken(),
						name: row.name,
						categoryId: row.categoryId!,
						serialNumber: row.serialNumber,
						status: 'AVAILABLE' as const,
						homeLocationId: row.homeLocationId,
						purchasedAt: row.purchasedAt ? new Date(row.purchasedAt) : null,
						notes: row.notes,
						nextMaintenanceAt
					}
				};
			});

			for (let offset = 0; offset < preparedAssets.length; offset += IMPORT_BATCH_CHUNK_SIZE) {
				const chunk = preparedAssets.slice(offset, offset + IMPORT_BATCH_CHUNK_SIZE);
				await tx.asset.createMany({
					data: chunk.map((entry) => entry.data)
				});

				await tx.auditLog.createMany({
					data: chunk.map((entry) => ({
						actorId: adminActor.id,
						action: 'ASSET_CREATED_VIA_IMPORT',
						entityType: 'Asset',
						entityId: entry.data.id,
						after: {
							code: entry.data.code,
							name: entry.data.name,
							serialNumber: entry.data.serialNumber,
							rowNumber: entry.rowNumber
						},
						ip: ip ?? null
					}))
				});
			}

			await writeAuditLog(tx, {
				actorId: adminActor.id,
				action: 'ASSET_CSV_IMPORTED',
				entityType: 'AssetImport',
				entityId: `import-${nowMs}`,
				after: {
					totalRows: previewRows.length,
					createdCount: preparedAssets.length,
					skippedDuplicateCount: skippedRows.length,
					failedCount: errors.length
				},
				ip: ip ?? null
			});

			return preparedAssets.map((entry) => entry.data);
		}, CSV_IMPORT_TX_OPTIONS)
		.catch((err) => {
			rethrowIfAssetUniqueConstraintError(err);
			throw err;
		});

	return {
		mode: 'commit' as const,
		totalRows: previewRows.length,
		validCount: validRows.length,
		skippedDuplicateCount: skippedRows.length,
		failedCount: errors.length,
		createdCount: createdAssets.length,
		createdAssets: createdAssets.map((a) => ({
			id: a.id,
			code: a.code,
			qrToken: a.qrToken,
			name: a.name,
			serialNumber: a.serialNumber
		})),
		previewRows,
		errors
	};
}
