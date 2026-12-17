import { Prisma } from '@prisma/client';
import { prisma } from '$lib/server/db';
import { DEFAULT_TX_OPTIONS, writeAuditLog } from '$lib/server/audit';
import { assertCan, type PolicyUser } from '$lib/server/policy';
import { AppError } from '$lib/shared/errors';
import { generateQrSvg, generateRandomQrToken } from './assetService';
import type { z } from 'zod';
import type { createLocationSchema, updateLocationSchema } from '$lib/shared/schemas/master';

export async function listLocations(
	actor: PolicyUser | null | undefined,
	params: { onlyActive?: boolean } = {}
) {
	assertCan(actor, 'asset:read');

	const items = await prisma.location.findMany({
		where: params.onlyActive ? { isActive: true } : undefined,
		orderBy: { name: 'asc' },
		include: {
			_count: {
				select: { assets: true }
			}
		}
	});

	return {
		items: items.map((l) => ({
			id: l.id,
			name: l.name,
			latitude: l.latitude,
			longitude: l.longitude,
			radiusM: l.radiusM,
			isActive: l.isActive,
			assetCount: l._count.assets,
			...(actor.role === 'ADMIN' ? { hasQuickQr: Boolean(l.quickReportToken) } : {})
		}))
	};
}

export async function createLocation(
	actor: PolicyUser | null | undefined,
	input: z.infer<typeof createLocationSchema>,
	ip?: string
) {
	assertCan(actor, 'master:manage');
	const adminActor = actor;

	const existing = await prisma.location.findFirst({
		where: { name: { equals: input.name.trim(), mode: 'insensitive' } }
	});
	if (existing) {
		throw new AppError('VALIDATION_ERROR', 'Nama lokasi sudah digunakan.', { field: 'name' });
	}

	try {
		const created = await prisma.$transaction(async (tx) => {
			const location = await tx.location.create({
				data: {
					name: input.name.trim(),
					latitude: input.latitude ?? null,
					longitude: input.longitude ?? null,
					radiusM: input.radiusM ?? 100,
					isActive: input.isActive ?? true
				}
			});

			await writeAuditLog(tx, {
				actorId: adminActor.id,
				action: 'LOCATION_CREATED',
				entityType: 'Location',
				entityId: location.id,
				after: location,
				ip: ip ?? null
			});

			return location;
		});

		return { location: created };
	} catch (err) {
		if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
			throw new AppError('VALIDATION_ERROR', 'Nama lokasi sudah digunakan.', { field: 'name' });
		}
		throw err;
	}
}

export async function updateLocation(
	actor: PolicyUser | null | undefined,
	id: string,
	input: z.infer<typeof updateLocationSchema>,
	ip?: string
) {
	assertCan(actor, 'master:manage');
	const adminActor = actor;

	const existing = await prisma.location.findUnique({ where: { id } });
	if (!existing) {
		throw new AppError('NOT_FOUND', 'Lokasi tidak ditemukan.');
	}

	if (input.name && input.name.trim().toLowerCase() !== existing.name.toLowerCase()) {
		const conflict = await prisma.location.findFirst({
			where: {
				id: { not: id },
				name: { equals: input.name.trim(), mode: 'insensitive' }
			}
		});
		if (conflict) {
			throw new AppError('VALIDATION_ERROR', 'Nama lokasi sudah digunakan.', { field: 'name' });
		}
	}

	try {
		const updated = await prisma.$transaction(async (tx) => {
			const location = await tx.location.update({
				where: { id },
				data: {
					...(input.name !== undefined ? { name: input.name.trim() } : {}),
					...(input.latitude !== undefined ? { latitude: input.latitude } : {}),
					...(input.longitude !== undefined ? { longitude: input.longitude } : {}),
					...(input.radiusM !== undefined ? { radiusM: input.radiusM } : {}),
					...(input.isActive !== undefined ? { isActive: input.isActive } : {})
				}
			});

			await writeAuditLog(tx, {
				actorId: adminActor.id,
				action: 'LOCATION_UPDATED',
				entityType: 'Location',
				entityId: location.id,
				before: {
					name: existing.name,
					latitude: existing.latitude,
					longitude: existing.longitude,
					radiusM: existing.radiusM,
					isActive: existing.isActive
				},
				after: {
					name: location.name,
					latitude: location.latitude,
					longitude: location.longitude,
					radiusM: location.radiusM,
					isActive: location.isActive
				},
				ip: ip ?? null
			});

			return location;
		});

		return { location: updated };
	} catch (err) {
		if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
			throw new AppError('VALIDATION_ERROR', 'Nama lokasi sudah digunakan.', { field: 'name' });
		}
		throw err;
	}
}

export async function issueOrRotateLocationQuickQr(
	actor: PolicyUser | null | undefined,
	locationId: string,
	options: {
		baseOrigin: string;
		rotate?: boolean;
		ip?: string;
	}
) {
	assertCan(actor, 'master:manage');
	const adminActor = actor;

	const existing = await prisma.location.findUnique({
		where: { id: locationId }
	});
	if (!existing) {
		throw new AppError('NOT_FOUND', 'Lokasi tidak ditemukan.');
	}

	const hadPreviousToken = Boolean(existing.quickReportToken);
	const shouldRotateOrIssue = options.rotate !== false || !existing.quickReportToken;

	let activeToken = existing.quickReportToken ?? '';
	let rotated = false;

	if (shouldRotateOrIssue) {
		let candidate = generateRandomQrToken();
		while (candidate === existing.quickReportToken) {
			candidate = generateRandomQrToken();
		}
		activeToken = candidate;
		rotated = hadPreviousToken;
	}

	await prisma.$transaction(async (tx) => {
		if (shouldRotateOrIssue) {
			await tx.location.update({
				where: { id: locationId },
				data: { quickReportToken: activeToken }
			});
		}

		await writeAuditLog(tx, {
			actorId: adminActor.id,
			action: !shouldRotateOrIssue
				? 'LOCATION_QUICK_QR_REPRINTED'
				: rotated
					? 'LOCATION_QUICK_QR_ROTATED'
					: 'LOCATION_QUICK_QR_ISSUED',
			entityType: 'Location',
			entityId: existing.id,
			before: { hadQuickQr: hadPreviousToken },
			after: {
				locationName: existing.name,
				hasQuickQr: true,
				rotated
			},
			ip: options.ip ?? null
		});
	}, DEFAULT_TX_OPTIONS);

	const normalizedOrigin = (process.env.PUBLIC_BASE_URL?.trim() || options.baseOrigin).replace(
		/\/+$/,
		''
	);
	const quickReportUrl = `${normalizedOrigin}/lapor/${activeToken}`;
	const qrSvg = await generateQrSvg(quickReportUrl);

	return {
		location: {
			id: existing.id,
			name: existing.name,
			isActive: existing.isActive
		},
		quickReportToken: activeToken,
		quickReportUrl,
		qrSvg,
		rotated
	};
}
