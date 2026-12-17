import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '$lib/server/db';
import { runInTx, writeAuditLog } from '$lib/server/audit';
import { lockGlobalGuard, trackAssetRowLockInTest } from '$lib/server/locks';
import {
	dispatchNotification,
	resolveNotificationConfig,
	type DispatchNotificationOptions
} from '$lib/server/notify';
import { warrantyWindow, wibDay } from './cmdbService';

const MAX_ATTEMPTS = 3;
const eventType = 'WARRANTY_EXPIRY';
interface Options {
	now?: Date;
	actorId?: string;
	notifyOptions?: DispatchNotificationOptions;
	assetIds?: string[];
	adminIds?: string[];
}

async function enqueue(id: string, options: Options) {
	const cfg = resolveNotificationConfig(options.notifyOptions?.config);
	return runInTx(undefined, async (tx) => {
		await lockGlobalGuard(tx, 'job_runner_guard');
		trackAssetRowLockInTest(tx, id);
		await tx.$queryRaw`SELECT id FROM "Asset" WHERE id=${id} FOR UPDATE`;
		const asset = await tx.asset.findFirst({
			where: {
				id,
				status: { not: 'RETIRED' },
				warrantyExpiresAt: warrantyWindow(options.now ?? new Date())
			},
			select: { code: true, name: true, warrantyExpiresAt: true }
		});
		if (!asset?.warrantyExpiresAt) return 0;
		const day = wibDay(asset.warrantyExpiresAt);
		const admins = await tx.user.findMany({
			where: { role: 'ADMIN', isActive: true, id: { in: options.adminIds } },
			select: { id: true }
		});
		const targets: Pick<
			Prisma.NotificationDeliveryCreateManyInput,
			'channel' | 'recipientUserId' | 'destination'
		>[] = admins.map((a) => ({ channel: 'IN_APP', recipientUserId: a.id }));
		targets.push(
			{ channel: 'TELEGRAM', destination: cfg.telegramDefaultChatId || null },
			{ channel: 'WHATSAPP', destination: cfg.supervisorContact || null }
		);
		const { count } = await tx.notificationDelivery.createMany({
			skipDuplicates: true,
			data: targets.map((target) => ({
				...target,
				eventType,
				subject: 'Garansi aset akan berakhir',
				body: 'Garansi ' + asset.code + ' (' + asset.name + ') berakhir pada ' + day + ' WIB.',
				dedupeKey: [
					eventType,
					id,
					day,
					target.channel,
					target.recipientUserId ?? target.destination ?? 'unconfigured'
				].join(':')
			}))
		});
		if (count)
			await writeAuditLog(tx, {
				actorId: options.actorId,
				action: 'WARRANTY_REMINDER_QUEUED',
				entityType: 'Asset',
				entityId: id,
				after: { day, count }
			});
		return count;
	});
}

export async function deliverWarrantyQueue(options: Options = {}) {
	let sent = 0,
		failed = 0,
		skipped = 0;
	for (;;) {
		const now = options.now ?? new Date();
		const eligible: Prisma.NotificationDeliveryWhereInput = {
			eventType,
			status: { in: ['PENDING', 'FAILED'] },

			...(options.assetIds
				? {
						OR: options.assetIds.map((id) => ({
							dedupeKey: { startsWith: eventType + ':' + id + ':' }
						}))
					}
				: {}),
			AND: [
				{ OR: [{ claimedUntil: null }, { claimedUntil: { lte: now } }] },
				{ OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] }
			]
		};
		// Setelah crash pada percobaan terakhir, jangan kirim ulang hasil yang tidak pasti.
		const abandoned = await prisma.notificationDelivery.findMany({
			where: {
				...eligible,
				attempts: { gte: MAX_ATTEMPTS },
				claimId: { not: null },
				claimedUntil: { lte: now }
			},
			take: 50,
			select: { id: true, claimId: true }
		});
		for (const row of abandoned) {
			await runInTx(undefined, async (tx) => {
				const expired = await tx.notificationDelivery.updateMany({
					where: { id: row.id, claimId: row.claimId },
					data: {
						status: 'FAILED',
						claimedUntil: null,
						claimId: null,
						nextAttemptAt: null,
						errorMessage: 'Klaim terakhir kedaluwarsa. Periksa status pada penyedia.'
					}
				});
				if (expired.count) {
					await writeAuditLog(tx, {
						action: 'WARRANTY_DELIVERY_FAILED',
						entityType: 'NotificationDelivery',
						entityId: row.id,
						after: { reason: 'CLAIM_EXPIRED' }
					});
					failed++;
				}
			});
		}
		eligible.attempts = { lt: MAX_ATTEMPTS };
		const batch = await prisma.notificationDelivery.findMany({
			where: eligible,
			take: 50,
			orderBy: { id: 'asc' }
		});
		if (!batch.length) {
			if (abandoned.length === 50) continue;
			break;
		}
		for (const item of batch) {
			const claimId = randomUUID();
			const clock = options.now ?? new Date();
			const claimed = await prisma.notificationDelivery.updateMany({
				where: { ...eligible, id: item.id },
				data: {
					claimId,
					claimedUntil: new Date(clock.getTime() + 60000),
					attempts: { increment: 1 }
				}
			});
			if (!claimed.count) continue;
			const [, assetId, day] = item.dedupeKey.split(':');
			const cfg = resolveNotificationConfig(options.notifyOptions?.config);
			const destination =
				item.channel === 'TELEGRAM' ? cfg.telegramDefaultChatId : cfg.supervisorContact;

			const asset = await prisma.asset.findFirst({
				where: {
					id: assetId,
					status: { not: 'RETIRED' },
					warrantyExpiresAt: warrantyWindow(clock)
				},
				select: { warrantyExpiresAt: true }
			});
			const valid =
				asset?.warrantyExpiresAt &&
				wibDay(asset.warrantyExpiresAt) === day &&
				(item.channel === 'IN_APP' || (destination || null) === item.destination) &&
				(item.channel !== 'IN_APP' ||
					(item.recipientUserId &&
						(await prisma.user.count({
							where: { id: item.recipientUserId, role: 'ADMIN', isActive: true }
						}))));
			if (!valid) {
				await runInTx(undefined, async (tx) => {
					await tx.notificationDelivery.update({
						where: { id: item.id, claimId },
						data: {
							status: 'SKIPPED',
							claimId: null,
							claimedUntil: null,
							nextAttemptAt: null,
							errorMessage: 'Pengingat tidak lagi relevan.'
						}
					});
					await writeAuditLog(tx, {
						action: 'WARRANTY_DELIVERY_SKIPPED',
						entityType: 'NotificationDelivery',
						entityId: item.id
					});
				});
				skipped++;
				continue;
			}
			const { delivery } = await dispatchNotification(item, {
				...options.notifyOptions,
				claim: { id: claimId, now: clock, maxAttempts: MAX_ATTEMPTS }
			});
			if (delivery.status === 'SENT') sent++;
			else if (delivery.status === 'FAILED') failed++;
			else skipped++;
		}
	}
	return { sent, failed, skipped };
}

export async function runWarrantyExpiryJob(options: Options = {}) {
	const startedAt = new Date();
	const summary = { evaluated: 0, queued: 0, sent: 0, failed: 0, skipped: 0 };
	let ok = true;
	try {
		let last: string | undefined;
		for (;;) {
			const batch: { id: string }[] = await prisma.asset.findMany({
				where: {
					id: { gt: last, in: options.assetIds },
					status: { not: 'RETIRED' },
					warrantyExpiresAt: warrantyWindow(options.now ?? startedAt)
				},
				select: { id: true },
				orderBy: { id: 'asc' },
				take: 100
			});
			if (!batch.length) break;
			for (const { id } of batch) {
				summary.evaluated++;
				summary.queued += await enqueue(id, options);
				last = id;
			}
		}
		Object.assign(summary, await deliverWarrantyQueue(options));
	} catch {
		ok = false;
	}
	const run = await prisma.scheduledJobRun.create({
		data: {
			jobName: eventType,
			startedAt,
			finishedAt: new Date(),
			ok,
			summary,
			errorText: ok ? null : 'Gagal memproses pengingat garansi.'
		}
	});
	return { ok, summary, runId: run.id };
}
