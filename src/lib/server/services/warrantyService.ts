import { randomUUID } from 'node:crypto';
import type { Prisma, NotificationDelivery, ConsumableItem } from '@prisma/client';
import { prisma } from '$lib/server/db';
import { type DbTx, runInTx, writeAuditLog } from '$lib/server/audit';
import { lockContracts, lockGlobalGuard, trackAssetRowLockInTest } from '$lib/server/locks';
import {
	deliveryPrefixes,
	type QueueEvent,
	dispatchNotification,
	resolveNotificationConfig,
	type DispatchNotificationOptions
} from '$lib/server/notify';
import { warrantyWindow, wibDay } from './cmdbService';

import { licenseCalendar } from './licenseCalendar';

const MAX_ATTEMPTS = 3;
const eventType = 'WARRANTY_EXPIRY';
interface Options {
	now?: Date;
	actorId?: string;
	notifyOptions?: DispatchNotificationOptions;
	contractIds?: string[];
	assetIds?: string[];
	itemIds?: string[];
	adminIds?: string[];
}

async function enqueueTeam(
	tx: DbTx,
	options: Options,
	eventType: QueueEvent,
	id: string,
	day: string | number,
	subject: string,
	body: string
) {
	const cfg = resolveNotificationConfig(options.notifyOptions?.config);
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
			subject,
			body,
			dedupeKey: [
				eventType,
				id,
				day,
				target.channel,
				target.recipientUserId ?? target.destination ?? 'unconfigured'
			].join(':')
		}))
	});
	return count;
}

export async function enqueueLowStock(tx: DbTx, item: ConsumableItem, actorId: string) {
	const count = await enqueueTeam(
		tx,
		{},
		'LOW_STOCK',
		item.id,
		item.version,
		'Stok IT menipis',
		item.sku + ' (' + item.name + '), saldo ' + item.stock + ', minimum ' + item.minStock + '.'
	);
	await writeAuditLog(tx, {
		actorId,
		action: 'LOW_STOCK_QUEUED',
		entityType: 'ConsumableItem',
		entityId: item.id,
		after: { version: item.version, count }
	});
}

async function enqueue(id: string, options: Options) {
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
		const count = await enqueueTeam(
			tx,
			options,
			eventType,
			id,
			day,
			'Garansi aset akan berakhir',
			'Garansi ' + asset.code + ' (' + asset.name + ') berakhir pada ' + day + ' WIB.'
		);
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

export function deliverWarrantyQueue(options: Options = {}) {
	return deliverQueue(eventType, options);
}
export function deliverLicenseQueue(options: Options = {}) {
	return deliverQueue('LICENSE_EXPIRY', options);
}

async function isRelevant(event: QueueEvent, item: NotificationDelivery, clock: Date) {
	const [type, id, period, ...tail] = item.dedupeKey.split(':');
	if (type !== event || !id || !period) return false;
	const target = [item.channel, item.recipientUserId ?? item.destination ?? 'unconfigured'].join(
		':'
	);
	switch (event) {
		case 'LOW_STOCK':
			return (
				tail.join(':') === target &&
				/^\d+$/.test(period) &&
				!!(await prisma.consumableItem.count({
					where: {
						id,
						isActive: true,
						stock: { lte: prisma.consumableItem.fields.minStock },
						lowStockVersion: Number(period)
					}
				}))
			);
		case 'WARRANTY_EXPIRY': {
			const asset = await prisma.asset.findFirst({
				where: { id, status: { not: 'RETIRED' }, warrantyExpiresAt: warrantyWindow(clock) },
				select: { warrantyExpiresAt: true }
			});
			return (
				tail.join(':') === target &&
				!!asset?.warrantyExpiresAt &&
				wibDay(asset.warrantyExpiresAt) === period
			);
		}
		case 'LICENSE_EXPIRY': {
			const [expiry, tier, ...channel] = tail;
			if (channel.join(':') !== target) return false;
			const c = await prisma.licenseContract.findUnique({
				where: { id },
				select: { isActive: true, expiresOn: true, renewalVersion: true }
			});
			return (
				!!c?.isActive &&
				!!c.expiresOn &&
				String(c.renewalVersion) === period &&
				c.expiresOn.toISOString().slice(0, 10) === expiry &&
				licenseCalendar(clock).tier(c.expiresOn) === tier
			);
		}
	}
}

async function deliverQueue(eventType: QueueEvent, options: Options) {
	const ids = {
		WARRANTY_EXPIRY: options.assetIds,
		LOW_STOCK: options.itemIds,
		LICENSE_EXPIRY: options.contractIds
	}[eventType];
	const prefix = deliveryPrefixes[eventType];
	let sent = 0,
		failed = 0,
		skipped = 0;
	for (;;) {
		const now = options.now ?? new Date();
		const eligible: Prisma.NotificationDeliveryWhereInput = {
			eventType,
			status: { in: ['PENDING', 'FAILED'] },

			...(ids
				? {
						OR: ids.map((id) => ({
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
						action: prefix + '_DELIVERY_FAILED',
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
			const cfg = resolveNotificationConfig(options.notifyOptions?.config);
			const destination =
				item.channel === 'TELEGRAM' ? cfg.telegramDefaultChatId : cfg.supervisorContact;

			const relevant = await isRelevant(eventType, item, clock);
			const valid =
				relevant &&
				(item.channel === 'IN_APP' || (destination || null) === item.destination) &&
				(item.channel !== 'IN_APP' ||
					(item.recipientUserId &&
						(await prisma.user.count({
							where: { id: item.recipientUserId, role: 'ADMIN', isActive: true }
						}))));
			if (!valid) {
				await runInTx(undefined, async (tx) => {
					const updated = await tx.notificationDelivery.updateMany({
						where: { id: item.id, claimId },
						data: {
							status: 'SKIPPED',
							claimId: null,
							claimedUntil: null,
							nextAttemptAt: null,
							errorMessage: 'Pengingat tidak lagi relevan.'
						}
					});
					if (!updated.count) return;
					await writeAuditLog(tx, {
						action: prefix + '_DELIVERY_SKIPPED',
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

async function enqueueLicense(id: string, options: Options) {
	return runInTx(undefined, async (tx) => {
		await lockGlobalGuard(tx, 'job_runner_guard');
		await lockContracts(tx, [id]);
		await tx.$queryRaw`SELECT id FROM "LicenseContract" WHERE id=${id} FOR UPDATE`;
		const c = await tx.licenseContract.findUnique({ where: { id } });
		if (!c?.isActive || !c.expiresOn) return 0;
		const tier = licenseCalendar(options.now ?? new Date()).tier(c.expiresOn);
		if (!tier) return 0;
		const expiry = c.expiresOn.toISOString().slice(0, 10);
		const count = await enqueueTeam(
			tx,
			options,
			'LICENSE_EXPIRY',
			id,
			[c.renewalVersion, expiry, tier].join(':'),
			c.code + ' · ' + tier,
			c.name + ' · ' + expiry + ' WIB'
		);
		if (count)
			await writeAuditLog(tx, {
				actorId: options.actorId,
				action: 'LICENSE_REMINDER_QUEUED',
				entityType: 'LicenseContract',
				entityId: id,
				after: { expiry, tier, count, renewalVersion: c.renewalVersion }
			});
		return count;
	});
}

export function runLicenseExpiryJob(options: Options = {}) {
	return runExpiry('LICENSE_EXPIRY', options);
}
export function runWarrantyExpiryJob(options: Options = {}) {
	return runExpiry('WARRANTY_EXPIRY', options);
}
async function runExpiry(eventType: 'WARRANTY_EXPIRY' | 'LICENSE_EXPIRY', options: Options) {
	const license = eventType === 'LICENSE_EXPIRY';
	const { today, ranges } = licenseCalendar(options.now ?? new Date());
	const startedAt = new Date();
	const summary = { evaluated: 0, queued: 0, sent: 0, failed: 0, skipped: 0 };
	let ok = true;
	try {
		let last: string | undefined;
		for (;;) {
			const batch: { id: string }[] = license
				? await prisma.licenseContract.findMany({
						where: {
							id: { gt: last, in: options.contractIds },
							isActive: true,
							expiresOn: { gte: today, lte: ranges['H-30'].lte }
						},
						select: { id: true },
						orderBy: { id: 'asc' },
						take: 100
					})
				: await prisma.asset.findMany({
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
				summary.queued += await (license ? enqueueLicense : enqueue)(id, options);
				last = id;
			}
		}
		Object.assign(summary, await deliverQueue(eventType, options));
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
			errorText: ok
				? null
				: license
					? 'Gagal memproses pengingat lisensi.'
					: 'Gagal memproses pengingat garansi.'
		}
	});
	return { ok, summary, runId: run.id };
}

export async function runLowStockJob(options: Options = {}) {
	const startedAt = new Date();
	let ok = true,
		summary = { sent: 0, failed: 0, skipped: 0 };
	try {
		summary = await deliverQueue('LOW_STOCK', options);
	} catch {
		ok = false;
	}
	const run = await prisma.scheduledJobRun.create({
		data: {
			jobName: 'LOW_STOCK',
			startedAt,
			finishedAt: new Date(),
			ok,
			summary,
			errorText: ok ? null : 'Antrean stok gagal diproses.'
		}
	});
	return { ok, summary, runId: run.id };
}
