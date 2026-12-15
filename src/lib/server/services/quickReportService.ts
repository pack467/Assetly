import type { z } from 'zod';
import { DEFAULT_TX_OPTIONS, writeAuditLog } from '$lib/server/audit';
import { prisma } from '$lib/server/db';
import { mapActiveOutageBannersResponseDto, type PublicOutageBannerDto } from '$lib/server/dto';
import { dispatchNotification, type DispatchNotificationOptions } from '$lib/server/notify';
import {
	deletePrivateEvidenceFile,
	generateEvidenceImageKey,
	savePrivateEvidenceFile,
	validateJpegBuffer
} from '$lib/server/storage';
import { AssetStatusLabels, type AssetStatusKey } from '$lib/shared/enums';
import { AppError } from '$lib/shared/errors';
import type { submitQuickReportSchema } from '$lib/shared/schemas/helpdesk';
import { listActiveOutageBanners } from './outageService';
import { generateNextSupportTicketCode } from './supportTicketService';

const IDENTICAL_UNKNOWN_QR_MESSAGE = 'Kode QR lapor cepat tidak dikenali atau sudah tidak berlaku.';

function createNotFoundQrError(): AppError {
	return new AppError('NOT_FOUND', IDENTICAL_UNKNOWN_QR_MESSAGE);
}

export type QuickReportPublicTarget =
	| {
			kind: 'LOCATION';
			locationName: string;
	  }
	| {
			kind: 'ASSET';
			assetCode: string;
			assetName: string;
			assetStatus: AssetStatusKey;
			assetStatusLabel: string;
			categoryName: string;
			locationName: string | null;
	  };

interface ResolvedQuickReportTarget {
	kind: 'LOCATION' | 'ASSET';
	locationId: string | null;
	assetId: string | null;
	targetLabel: string;
	publicSummary: QuickReportPublicTarget;
}

async function resolveQuickReportTarget(rawToken: string): Promise<ResolvedQuickReportTarget> {
	const token = (rawToken ?? '').trim();
	if (token.length < 8 || token.length > 128) {
		throw createNotFoundQrError();
	}

	const [matchedLocation, matchedAsset] = await Promise.all([
		prisma.location.findUnique({
			where: { quickReportToken: token },
			select: {
				id: true,
				name: true,
				isActive: true
			}
		}),
		prisma.asset.findUnique({
			where: { qrToken: token },
			select: {
				id: true,
				code: true,
				name: true,
				status: true,
				homeLocationId: true,
				category: { select: { name: true } },
				homeLocation: { select: { name: true } }
			}
		})
	]);

	if (matchedLocation && matchedLocation.isActive) {
		return {
			kind: 'LOCATION',
			locationId: matchedLocation.id,
			assetId: null,
			targetLabel: matchedLocation.name,
			publicSummary: {
				kind: 'LOCATION',
				locationName: matchedLocation.name
			}
		};
	}

	if (matchedAsset && matchedAsset.status !== 'RETIRED') {
		return {
			kind: 'ASSET',
			locationId: matchedAsset.homeLocationId,
			assetId: matchedAsset.id,
			targetLabel: `${matchedAsset.code} — ${matchedAsset.name}`,
			publicSummary: {
				kind: 'ASSET',
				assetCode: matchedAsset.code,
				assetName: matchedAsset.name,
				assetStatus: matchedAsset.status,
				assetStatusLabel: AssetStatusLabels[matchedAsset.status],
				categoryName: matchedAsset.category.name,
				locationName: matchedAsset.homeLocation?.name ?? null
			}
		};
	}

	// Token tidak ada, sudah dirotasi, lokasi nonaktif, atau aset afkir -> 404 identik tanpa membedakan penyebab
	throw createNotFoundQrError();
}

export async function getQuickReportContextByToken(rawToken: string): Promise<{
	target: QuickReportPublicTarget;
	categories: Array<{ id: string; name: string; defaultType: string }>;
	outages: PublicOutageBannerDto[];
}> {
	const resolved = await resolveQuickReportTarget(rawToken);

	const [categories, rawOutages] = await Promise.all([
		prisma.ticketCategory.findMany({
			where: { isActive: true },
			orderBy: { name: 'asc' },
			select: {
				id: true,
				name: true,
				defaultType: true
			}
		}),
		listActiveOutageBanners()
	]);

	const safeOutages = mapActiveOutageBannersResponseDto(rawOutages as never).items;

	return {
		target: resolved.publicSummary,
		categories,
		outages: safeOutages
	};
}

export async function submitQuickReportByToken(
	rawToken: string,
	input: z.infer<typeof submitQuickReportSchema>,
	options: {
		fileBuffer?: Buffer | null;
		mimeType?: string;
		ip?: string;
		notifyOptions?: DispatchNotificationOptions;
	} = {}
) {
	const resolved = await resolveQuickReportTarget(rawToken);

	const category = await prisma.ticketCategory.findUnique({
		where: { id: input.categoryId }
	});
	if (!category || !category.isActive) {
		throw new AppError(
			'VALIDATION_ERROR',
			category
				? 'Kategori kendala ini sudah tidak aktif.'
				: 'Kategori kendala yang dipilih tidak ditemukan.',
			{ field: 'categoryId' }
		);
	}

	let savedImageKey: string | null = null;
	if (options.fileBuffer && options.fileBuffer.byteLength > 0) {
		validateJpegBuffer(options.fileBuffer, options.mimeType ?? input.mimeType ?? 'image/jpeg');
		savedImageKey = generateEvidenceImageKey('TICKET');
		await savePrivateEvidenceFile(savedImageKey, options.fileBuffer);
	}

	const now = new Date();
	const firstRespondDueAt = new Date(now.getTime() + category.responseSlaMinutes * 60_000);
	const resolveDueAt = new Date(now.getTime() + category.resolveSlaMinutes * 60_000);
	const ticketType = input.type ?? category.defaultType;

	const guestName = input.guestReporterName.trim();
	const guestNik = input.guestReporterNik?.trim() || null;
	const guestContact = input.guestReporterContact?.trim() || null;

	let createdTicket;
	try {
		createdTicket = await prisma.$transaction(async (tx) => {
			const code = await generateNextSupportTicketCode(tx, now);

			let guestEvidenceId: string | null = null;
			if (savedImageKey) {
				const ev = await tx.evidence.create({
					data: {
						purpose: 'TICKET',
						imageKey: savedImageKey,
						userId: null,
						takenAtDevice: now,
						uploadedAtDevice: now,
						receivedAtServer: now,
						clockSkewSec: 0,
						rawClockSkewSec: 0,
						offlineDelaySec: 0,
						gpsAvailable: false,
						isMockLocation: false,
						locationId: resolved.locationId,
						riskLevel: 'NORMAL'
					}
				});
				guestEvidenceId = ev.id;
			}

			const created = await tx.supportTicket.create({
				data: {
					code,
					type: ticketType,
					status: 'NEW',
					source: 'QUICK_QR',
					priority: 2,
					categoryId: category.id,
					title: input.title.trim(),
					description: input.description.trim(),
					requesterId: null,
					createdById: null,
					guestReporterName: guestName,
					guestReporterNik: guestNik,
					guestReporterContact: guestContact,
					assetId: resolved.assetId,
					locationId: resolved.locationId,
					firstRespondDueAt,
					resolveDueAt,
					...(guestEvidenceId
						? {
								evidences: {
									create: {
										evidenceId: guestEvidenceId,
										caption: `Foto QR Lapor Cepat (${guestName})`
									}
								}
							}
						: {})
				}
			});

			await writeAuditLog(tx, {
				actorId: null,
				action: 'SUPPORT_TICKET_QUICK_QR_CREATED',
				entityType: 'SupportTicket',
				entityId: created.id,
				after: {
					code: created.code,
					source: created.source,
					type: created.type,
					targetKind: resolved.kind,
					locationId: created.locationId,
					assetId: created.assetId,
					guestReporterName: created.guestReporterName,
					hasPhoto: Boolean(guestEvidenceId)
				},
				ip: options.ip ?? null
			});

			return created;
		}, DEFAULT_TX_OPTIONS);
	} catch (err) {
		if (savedImageKey) {
			await deletePrivateEvidenceFile(savedImageKey);
		}
		throw err;
	}

	// Kirim alert Telegram & WhatsApp instan ke tim IT untuk laporan QR Lapor Cepat baru
	const identitySummary = [guestName, guestNik ? `NIK/Div: ${guestNik}` : null, guestContact]
		.filter(Boolean)
		.join(' · ');
	const subject = `[QR LAPOR CEPAT] ${createdTicket.code}: ${createdTicket.title}`;
	const body = `Laporan QR Cepat baru masuk.\nNomor: ${createdTicket.code}\nTitik QR: ${resolved.targetLabel}\nPelapor: ${identitySummary}\nKategori: ${category.name}\nKeluhan: ${createdTicket.title}`;

	for (const ch of ['TELEGRAM', 'WHATSAPP'] as const) {
		await dispatchNotification(
			{
				dedupeKey: `TICKET_QUICK_QR_CREATED:${ch}:${createdTicket.id}`,
				eventType: 'TICKET_QUICK_QR_CREATED',
				channel: ch,
				subject,
				body
			},
			options.notifyOptions
		);
	}

	return {
		ticket: {
			code: createdTicket.code,
			status: createdTicket.status,
			type: createdTicket.type,
			categoryName: category.name,
			targetLabel: resolved.targetLabel,
			title: createdTicket.title,
			createdAt: createdTicket.createdAt.toISOString(),
			firstRespondDueAt: createdTicket.firstRespondDueAt.toISOString(),
			resolveDueAt: createdTicket.resolveDueAt.toISOString()
		}
	};
}
