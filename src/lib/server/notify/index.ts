import { AppError } from '$lib/shared/errors';
import { createHmac, randomUUID } from 'node:crypto';
import {
	Prisma,
	type NotificationChannel,
	type NotificationDelivery,
	type NotificationDeliveryStatus
} from '@prisma/client';
import { env } from '$env/dynamic/private';
import type { z } from 'zod';
import { DEFAULT_TX_OPTIONS, writeAuditLog } from '$lib/server/audit';
import { prisma } from '$lib/server/db';
import { logger } from '$lib/server/logger';
import { assertCan, type PolicyUser } from '$lib/server/policy';
import type {
	listNotificationsQuerySchema,
	sendTestNotificationSchema
} from '$lib/shared/schemas/m5b';

export interface NotificationRuntimeConfig {
	telegramBotToken: string;
	telegramDefaultChatId: string;
	whatsappWebhookUrl: string;
	whatsappWebhookSecret: string;
	supervisorContact: string;
}

export interface DispatchNotificationInput {
	dedupeKey: string;
	eventType: string;
	channel: NotificationChannel;
	recipientUserId?: string | null;
	destination?: string | null;
	subject?: string | null;
	body: string;
}

export interface DispatchNotificationOptions {
	fetchFn?: typeof fetch;
	config?: Partial<NotificationRuntimeConfig>;
	retrySkipped?: boolean;
	claim?: { id: string; now: Date; maxAttempts: number };
}

export function resolveNotificationConfig(
	overrides?: Partial<NotificationRuntimeConfig>
): NotificationRuntimeConfig {
	return {
		telegramBotToken: (
			overrides?.telegramBotToken ??
			process.env.TELEGRAM_BOT_TOKEN ??
			env.TELEGRAM_BOT_TOKEN ??
			''
		).trim(),
		telegramDefaultChatId: (
			overrides?.telegramDefaultChatId ??
			process.env.TELEGRAM_IT_GROUP_CHAT_ID ??
			env.TELEGRAM_IT_GROUP_CHAT_ID ??
			''
		).trim(),
		whatsappWebhookUrl: (
			overrides?.whatsappWebhookUrl ??
			process.env.WHATSAPP_WEBHOOK_URL ??
			env.WHATSAPP_WEBHOOK_URL ??
			''
		).trim(),
		whatsappWebhookSecret: (
			overrides?.whatsappWebhookSecret ??
			process.env.WHATSAPP_WEBHOOK_SECRET ??
			env.WHATSAPP_WEBHOOK_SECRET ??
			''
		).trim(),
		supervisorContact: (
			overrides?.supervisorContact ??
			process.env.IT_ESCALATION_SUPERVISOR_CONTACT ??
			env.IT_ESCALATION_SUPERVISOR_CONTACT ??
			''
		).trim()
	};
}

function sanitizeNotificationError(rawMessage: string, cfg: NotificationRuntimeConfig): string {
	let cleaned = rawMessage;
	if (cfg.telegramBotToken && cfg.telegramBotToken.length >= 4) {
		cleaned = cleaned.split(cfg.telegramBotToken).join('[REDACTED_TELEGRAM_TOKEN]');
	}
	if (cfg.whatsappWebhookSecret && cfg.whatsappWebhookSecret.length >= 4) {
		cleaned = cleaned.split(cfg.whatsappWebhookSecret).join('[REDACTED_WEBHOOK_SECRET]');
	}
	return cleaned.slice(0, 500);
}

/**
 * Mengirim notifikasi secara idempoten berbasis `NotificationDelivery.dedupeKey` (Bagian 7.6, 14, & PLAN_M5_2A Bagian 6):
 * - Mendukung kanal `IN_APP`, `TELEGRAM` (Bot API langsung), dan `WHATSAPP` (HTTP Webhook JSON generik + HMAC-SHA256).
 * - Bila kredensial kanal eksternal belum dikonfigurasi, pengiriman ditandai `SKIPPED` tanpa melempar error yang menghentikan job.
 * - Bila `dedupeKey` sudah berstatus `SENT` (atau `SKIPPED` ketika `retrySkipped` tidak diminta), pengiriman tidak diulang (anti-spam).
 */
export const deliveryPrefixes = {
	WARRANTY_EXPIRY: 'WARRANTY',
	LOW_STOCK: 'LOW_STOCK',
	LICENSE_EXPIRY: 'LICENSE'
} as const;
export type QueueEvent = keyof typeof deliveryPrefixes;

export async function dispatchNotification(
	input: DispatchNotificationInput,
	options: DispatchNotificationOptions = {}
): Promise<{ delivery: NotificationDelivery; deduplicated: boolean }> {
	const cfg = resolveNotificationConfig(options.config);
	const fetchImpl = options.fetchFn ?? fetch;
	const dedupeKey = input.dedupeKey.trim();

	const existing = await prisma.notificationDelivery.findUnique({
		where: { dedupeKey }
	});

	if (existing) {
		if (existing.status === 'SENT' || (existing.status === 'SKIPPED' && !options.retrySkipped)) {
			return { delivery: existing, deduplicated: true };
		}
	}

	if (
		options.claim &&
		(!existing ||
			existing.claimId !== options.claim.id ||
			!Object.hasOwn(deliveryPrefixes, existing.eventType))
	)
		throw new AppError('DUPLICATE_OPERATION', 'Klaim pengiriman tidak berlaku.');
	const resolvedDestination =
		input.channel === 'TELEGRAM'
			? input.destination?.trim() || cfg.telegramDefaultChatId || null
			: input.channel === 'WHATSAPP'
				? input.destination?.trim() || cfg.supervisorContact || null
				: input.destination?.trim() || null;

	let record: NotificationDelivery;
	if (existing) {
		record = existing;
	} else {
		try {
			record = await prisma.notificationDelivery.create({
				data: {
					dedupeKey,
					eventType: input.eventType.trim(),
					channel: input.channel,
					recipientUserId: input.recipientUserId ?? null,
					destination: resolvedDestination,
					subject: input.subject?.trim() || null,
					body: input.body.trim(),
					status: 'PENDING',
					attempts: 0
				}
			});
		} catch (err) {
			if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
				const concurrent = await prisma.notificationDelivery.findUniqueOrThrow({
					where: { dedupeKey }
				});
				return { delivery: concurrent, deduplicated: true };
			}
			throw err;
		}
	}

	const now = options.claim?.now ?? new Date();
	const finish = async (data: Prisma.NotificationDeliveryUpdateInput) => {
		const claim = options.claim;
		if (!claim) return prisma.notificationDelivery.update({ where: { id: record.id }, data });
		// Percobaan sudah dihitung saat klaim. Pemilik lease lama tidak boleh menimpa hasil baru.
		return prisma.$transaction(async (tx) => {
			const delivery = await tx.notificationDelivery.update({
				where: { id: record.id, claimId: claim.id },
				data: {
					...data,
					attempts: undefined,
					claimedUntil: null,
					claimId: null,
					nextAttemptAt:
						data.status === 'FAILED' && record.attempts < claim.maxAttempts
							? new Date(now.getTime() + record.attempts * 15 * 60000)
							: null
				}
			});
			await writeAuditLog(tx, {
				action:
					deliveryPrefixes[record.eventType as QueueEvent] +
					'_DELIVERY_' +
					(record.eventType === 'LICENSE_EXPIRY' && delivery.nextAttemptAt
						? 'RETRY'
						: delivery.status),
				entityType: 'NotificationDelivery',
				entityId: delivery.id,
				after: { channel: delivery.channel, attempts: delivery.attempts }
			});
			return delivery;
		});
	};

	// 1. Kanal IN_APP: langsung tersimpan di database untuk ditampilkan pada panel pengguna/IT
	if (input.channel === 'IN_APP') {
		const updated = await finish({
			status: 'SENT',
			attempts: { increment: 1 },
			sentAt: now,
			errorMessage: null
		});
		return { delivery: updated, deduplicated: false };
	}

	// 2. Kanal TELEGRAM Bot API langsung
	if (input.channel === 'TELEGRAM') {
		if (!cfg.telegramBotToken || !resolvedDestination) {
			const skipped = await finish({
				status: 'SKIPPED',
				errorMessage: 'TELEGRAM_BOT_TOKEN atau ID chat tujuan belum dikonfigurasi.'
			});
			return { delivery: skipped, deduplicated: false };
		}

		const fullText = input.subject?.trim()
			? `[ITAM] ${input.subject.trim()}\n\n${input.body.trim()}`
			: `[ITAM] ${input.body.trim()}`;

		try {
			const res = await fetchImpl(
				`https://api.telegram.org/bot${cfg.telegramBotToken}/sendMessage`,
				{
					method: 'POST',
					signal: AbortSignal.timeout(15000),
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						chat_id: resolvedDestination,
						text: fullText
					})
				}
			);

			if (!res.ok) {
				const errBody =
					input.eventType === 'LICENSE_EXPIRY' ? '' : await res.text().catch(() => '');
				const safeErr = sanitizeNotificationError(`Telegram HTTP ${res.status}: ${errBody}`, cfg);
				const failed = await finish({
					status: 'FAILED',
					attempts: { increment: 1 },
					errorMessage: safeErr
				});
				return { delivery: failed, deduplicated: false };
			}

			const sent = await finish({
				status: 'SENT',
				destination: resolvedDestination,
				attempts: { increment: 1 },
				sentAt: now,
				errorMessage: null
			});
			return { delivery: sent, deduplicated: false };
		} catch (err) {
			if (
				err instanceof Prisma.PrismaClientKnownRequestError ||
				err instanceof Prisma.PrismaClientUnknownRequestError
			)
				throw err;
			const rawErr =
				input.eventType === 'LICENSE_EXPIRY'
					? 'Kanal notifikasi tidak dapat dihubungi.'
					: err instanceof Error
						? err.message
						: 'Gagal menghubungi Telegram Bot API';
			const safeErr = sanitizeNotificationError(rawErr, cfg);
			logger.warn(
				{ eventType: input.eventType, channel: 'TELEGRAM', err: safeErr },
				'Telegram delivery failed'
			);
			const failed = await finish({
				status: 'FAILED',
				attempts: { increment: 1 },
				errorMessage: safeErr
			});
			return { delivery: failed, deduplicated: false };
		}
	}

	// 3. Kanal WHATSAPP HTTP Webhook JSON generik (+ HMAC-SHA256 signature opsional)
	if (!cfg.whatsappWebhookUrl || !resolvedDestination) {
		const skipped = await finish({
			status: 'SKIPPED',
			errorMessage: 'WHATSAPP_WEBHOOK_URL atau nomor tujuan belum dikonfigurasi.'
		});
		return { delivery: skipped, deduplicated: false };
	}

	const payloadString = JSON.stringify({
		eventType: input.eventType.trim(),
		destination: resolvedDestination,
		subject: input.subject?.trim() || null,
		message: input.body.trim(),
		timestamp: now.toISOString()
	});

	const headers: Record<string, string> = {
		'content-type': 'application/json'
	};
	if (cfg.whatsappWebhookSecret) {
		const hmacHex = createHmac('sha256', cfg.whatsappWebhookSecret)
			.update(payloadString)
			.digest('hex');
		headers['x-webhook-signature'] = `sha256=${hmacHex}`;
	}

	try {
		const res = await fetchImpl(cfg.whatsappWebhookUrl, {
			method: 'POST',
			signal: AbortSignal.timeout(15000),
			headers,
			body: payloadString
		});

		if (!res.ok) {
			const errBody = input.eventType === 'LICENSE_EXPIRY' ? '' : await res.text().catch(() => '');
			const safeErr = sanitizeNotificationError(
				`WhatsApp Webhook HTTP ${res.status}: ${errBody}`,
				cfg
			);
			const failed = await finish({
				status: 'FAILED',
				attempts: { increment: 1 },
				errorMessage: safeErr
			});
			return { delivery: failed, deduplicated: false };
		}

		const sent = await finish({
			status: 'SENT',
			destination: resolvedDestination,
			attempts: { increment: 1 },
			sentAt: now,
			errorMessage: null
		});
		return { delivery: sent, deduplicated: false };
	} catch (err) {
		if (
			err instanceof Prisma.PrismaClientKnownRequestError ||
			err instanceof Prisma.PrismaClientUnknownRequestError
		)
			throw err;
		const rawErr =
			input.eventType === 'LICENSE_EXPIRY'
				? 'Kanal notifikasi tidak dapat dihubungi.'
				: err instanceof Error
					? err.message
					: 'Gagal menghubungi WhatsApp Webhook';
		const safeErr = sanitizeNotificationError(rawErr, cfg);
		logger.warn(
			{ eventType: input.eventType, channel: 'WHATSAPP', err: safeErr },
			'WhatsApp delivery failed'
		);
		const failed = await finish({
			status: 'FAILED',
			attempts: { increment: 1 },
			errorMessage: safeErr
		});
		return { delivery: failed, deduplicated: false };
	}
}

export async function listNotificationDeliveries(
	actor: PolicyUser | null | undefined,
	params: z.infer<typeof listNotificationsQuerySchema>
) {
	assertCan(actor, 'notification:manage');

	const page = Math.max(1, params.page ?? 1);
	const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 20));
	const skip = (page - 1) * pageSize;

	const where: Prisma.NotificationDeliveryWhereInput = {
		...(params.status ? { status: params.status as NotificationDeliveryStatus } : {}),
		...(params.channel ? { channel: params.channel as NotificationChannel } : {}),
		...(params.eventType ? { eventType: params.eventType } : {})
	};

	const cfg = resolveNotificationConfig();

	const [total, items] = await Promise.all([
		prisma.notificationDelivery.count({ where }),
		prisma.notificationDelivery.findMany({
			where,
			orderBy: { createdAt: 'desc' },
			skip,
			take: pageSize,
			include: {
				recipientUser: {
					select: { id: true, name: true, email: true, role: true }
				}
			}
		})
	]);

	return {
		items,
		channelsConfigured: {
			telegram: Boolean(cfg.telegramBotToken && cfg.telegramDefaultChatId),
			whatsapp: Boolean(cfg.whatsappWebhookUrl)
		},
		pagination: {
			page,
			pageSize,
			total,
			totalPages: Math.max(1, Math.ceil(total / pageSize))
		}
	};
}

export async function triggerTestNotification(
	actor: PolicyUser | null | undefined,
	input: z.infer<typeof sendTestNotificationSchema>,
	ip?: string,
	options?: DispatchNotificationOptions
) {
	assertCan(actor, 'notification:manage');

	const dedupeKey = `MANUAL_TEST:${input.channel}:${randomUUID()}`;
	const dispatched = await dispatchNotification(
		{
			dedupeKey,
			eventType: 'ADMIN_TEST_NOTIFICATION',
			channel: input.channel,
			recipientUserId: input.channel === 'IN_APP' ? actor.id : null,
			destination: input.destination ?? null,
			subject: input.subject ?? 'Uji Notifikasi Admin ITAM',
			body: input.message
		},
		options
	);

	await prisma.$transaction(async (tx) => {
		await writeAuditLog(tx, {
			actorId: actor.id,
			action: 'NOTIFICATION_TEST_TRIGGERED',
			entityType: 'NotificationDelivery',
			entityId: dispatched.delivery.id,
			after: {
				channel: dispatched.delivery.channel,
				status: dispatched.delivery.status,
				destination: dispatched.delivery.destination
			},
			ip: ip ?? null
		});
	}, DEFAULT_TX_OPTIONS);

	return dispatched;
}
