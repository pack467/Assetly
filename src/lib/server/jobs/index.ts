import { env } from '$env/dynamic/private';
import type { Prisma } from '@prisma/client';
import type { z } from 'zod';
import { DEFAULT_TX_OPTIONS, writeAuditLog } from '$lib/server/audit';
import { prisma } from '$lib/server/db';
import { lockEvidences, lockGlobalGuard } from '$lib/server/locks';
import { logger } from '$lib/server/logger';
import { dispatchNotification, type DispatchNotificationOptions } from '$lib/server/notify';
import { assertCan, type PolicyUser } from '$lib/server/policy';
import { deletePrivateEvidenceFile } from '$lib/server/storage';
import type {
	listScheduledJobsQuerySchema,
	triggerScheduledJobSchema
} from '$lib/shared/schemas/m5b';

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;

export interface OverdueEscalationSummary {
	evaluatedItems: number;
	newDeliveries: number;
	sentCount: number;
	deduplicated: number;
	byStage: {
		H_MINUS_1: number;
		D0: number;
		D3: number;
		D7: number;
	};
}

export interface PeriodicMaintenanceSummary {
	evaluatedAssets: number;
	ticketsOpened: number;
	openedTicketIds: string[];
}

export interface EvidenceRetentionSummary {
	retentionDays: number;
	cutoffIso: string;
	evaluatedCount: number;
	purgedCount: number;
}

async function recordJobRun<TSummary extends Record<string, unknown>>(params: {
	jobName: string;
	startedAt: Date;
	ok: boolean;
	summary?: TSummary;
	errorText?: string | null;
}) {
	return prisma.scheduledJobRun.create({
		data: {
			jobName: params.jobName,
			startedAt: params.startedAt,
			finishedAt: new Date(),
			ok: params.ok,
			...(params.summary ? { summary: params.summary as unknown as Prisma.InputJsonValue } : {}),
			errorText: params.errorText ?? null
		}
	});
}

/**
 * Job 1 (Tiap Jam — Bagian 7.6 & 14): Evaluasi keterlambatan & eskalasi bertahap secara idempoten.
 * Tahap:
 * - H-1 (<= 24 jam sebelum jatuh tempo): pengingat IN_APP ke peminjam.
 * - H+0 (0..3 hari lewat jatuh tempo): peringatan IN_APP ke peminjam.
 * - H+3 (3..7 hari lewat jatuh tempo): peringatan IN_APP + eskalasi TELEGRAM ke grup IT / Admin.
 * - H+7 (>= 7 hari lewat jatuh tempo): laporan eskalasi IN_APP + TELEGRAM + WHATSAPP ke penanggung jawab/atasan.
 */
export async function runOverdueEscalationJob(
	options: {
		now?: Date;
		loanItemIdsFilter?: string[];
		notifyOptions?: DispatchNotificationOptions;
	} = {}
): Promise<{ ok: boolean; runId: string; summary: OverdueEscalationSummary }> {
	const startedAt = new Date();
	const now = options.now ?? startedAt;

	const summary: OverdueEscalationSummary = {
		evaluatedItems: 0,
		newDeliveries: 0,
		sentCount: 0,
		deduplicated: 0,
		byStage: {
			H_MINUS_1: 0,
			D0: 0,
			D3: 0,
			D7: 0
		}
	};

	try {
		const activeItems = await prisma.loanItem.findMany({
			where: {
				returnedAt: null,
				...(options.loanItemIdsFilter && options.loanItemIdsFilter.length > 0
					? { id: { in: options.loanItemIdsFilter } }
					: {}),
				loan: {
					status: 'ACTIVE'
				}
			},
			include: {
				asset: {
					select: { id: true, code: true, name: true }
				},
				loan: {
					include: {
						borrower: {
							select: { id: true, name: true, email: true }
						}
					}
				}
			}
		});

		summary.evaluatedItems = activeItems.length;

		for (const item of activeItems) {
			const dueMs = item.loan.expectedReturnAt.getTime();
			const overdueMs = now.getTime() - dueMs;
			const remainingMs = dueMs - now.getTime();
			const dueLabel =
				item.loan.expectedReturnAt.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

			if (overdueMs >= 7 * DAY_MS) {
				summary.byStage.D7 += 1;
				const overdueDays = Math.floor(overdueMs / DAY_MS);
				const subject = `Eskalasi H+7 Pinjaman Terlambat (${item.asset.code})`;
				const body = `Barang ${item.asset.code} (${item.asset.name}) yang dipinjam oleh ${item.loan.borrower.name} telah melewati batas kembali (${dueLabel}) selama ${overdueDays} hari. Mohon tindak lanjut penanggung jawab.`;

				for (const ch of ['IN_APP', 'TELEGRAM', 'WHATSAPP'] as const) {
					const res = await dispatchNotification(
						{
							dedupeKey: `LOAN_OVERDUE_D7:${ch}:${item.id}`,
							eventType: 'LOAN_OVERDUE_D7',
							channel: ch,
							recipientUserId: ch === 'IN_APP' ? item.loan.borrowerId : null,
							subject,
							body
						},
						options.notifyOptions
					);
					if (res.deduplicated) {
						summary.deduplicated += 1;
					} else {
						summary.newDeliveries += 1;
						if (res.delivery.status === 'SENT') summary.sentCount += 1;
					}
				}
			} else if (overdueMs >= 3 * DAY_MS) {
				summary.byStage.D3 += 1;
				const overdueDays = Math.floor(overdueMs / DAY_MS);
				const subject = `Eskalasi H+3 Pinjaman Terlambat (${item.asset.code})`;
				const body = `Barang ${item.asset.code} (${item.asset.name}) atas nama ${item.loan.borrower.name} terlambat ${overdueDays} hari dari jadwal kembali (${dueLabel}).`;

				for (const ch of ['IN_APP', 'TELEGRAM'] as const) {
					const res = await dispatchNotification(
						{
							dedupeKey: `LOAN_OVERDUE_D3:${ch}:${item.id}`,
							eventType: 'LOAN_OVERDUE_D3',
							channel: ch,
							recipientUserId: ch === 'IN_APP' ? item.loan.borrowerId : null,
							subject,
							body
						},
						options.notifyOptions
					);
					if (res.deduplicated) {
						summary.deduplicated += 1;
					} else {
						summary.newDeliveries += 1;
						if (res.delivery.status === 'SENT') summary.sentCount += 1;
					}
				}
			} else if (overdueMs >= 0) {
				summary.byStage.D0 += 1;
				const res = await dispatchNotification(
					{
						dedupeKey: `LOAN_OVERDUE_D0:IN_APP:${item.id}`,
						eventType: 'LOAN_OVERDUE_D0',
						channel: 'IN_APP',
						recipientUserId: item.loan.borrowerId,
						subject: `Peringatan Jatuh Tempo (${item.asset.code})`,
						body: `Waktu peminjaman ${item.asset.code} (${item.asset.name}) telah melewati batas pengembalian (${dueLabel}). Segera kembalikan melalui menu Scan QR.`
					},
					options.notifyOptions
				);
				if (res.deduplicated) {
					summary.deduplicated += 1;
				} else {
					summary.newDeliveries += 1;
					if (res.delivery.status === 'SENT') summary.sentCount += 1;
				}
			} else if (remainingMs > 0 && remainingMs <= 24 * HOUR_MS) {
				summary.byStage.H_MINUS_1 += 1;
				const res = await dispatchNotification(
					{
						dedupeKey: `LOAN_DUE_H_MINUS_1:IN_APP:${item.id}`,
						eventType: 'LOAN_DUE_H_MINUS_1',
						channel: 'IN_APP',
						recipientUserId: item.loan.borrowerId,
						subject: `Pengingat Pengembalian Besok (${item.asset.code})`,
						body: `Pengingat ramah: barang ${item.asset.code} (${item.asset.name}) dijadwalkan kembali pada ${dueLabel}.`
					},
					options.notifyOptions
				);
				if (res.deduplicated) {
					summary.deduplicated += 1;
				} else {
					summary.newDeliveries += 1;
					if (res.delivery.status === 'SENT') summary.sentCount += 1;
				}
			}
		}

		const run = await recordJobRun({
			jobName: 'OVERDUE_ESCALATION',
			startedAt,
			ok: true,
			summary: summary as unknown as Record<string, unknown>
		});

		return { ok: true, runId: run.id, summary };
	} catch (err) {
		const msg = err instanceof Error ? err.message : 'Gagal menjalankan OVERDUE_ESCALATION';
		logger.error({ err: msg }, 'Scheduled job OVERDUE_ESCALATION failed');
		const run = await recordJobRun({
			jobName: 'OVERDUE_ESCALATION',
			startedAt,
			ok: false,
			summary: summary as unknown as Record<string, unknown>,
			errorText: msg
		});
		return { ok: false, runId: run.id, summary };
	}
}

/**
 * Job 2 (Harian — Bagian 14 & BR-22): Servis berkala otomatis.
 * Membuka `MaintenanceTicket` (`kind = PERIODIC`, `status = OPEN`) untuk barang jatuh tempo (`nextMaintenanceAt <= now`)
 * yang belum memiliki tiket perbaikan aktif (`OPEN` / `IN_PROGRESS`), TANPA menarik atau mengubah status barang yang sedang `BORROWED` (BR-22).
 */
export async function runPeriodicMaintenanceJob(
	options: {
		now?: Date;
		actorId?: string | null;
	} = {}
): Promise<{ ok: boolean; runId: string; summary: PeriodicMaintenanceSummary }> {
	const startedAt = new Date();
	const now = options.now ?? startedAt;

	const summary: PeriodicMaintenanceSummary = {
		evaluatedAssets: 0,
		ticketsOpened: 0,
		openedTicketIds: []
	};

	try {
		await prisma.$transaction(async (tx) => {
			// Kunci L1 global job_runner_guard agar eksekusi paralel tidak membuka dua tiket PERIODIC pada barang yang sama
			await lockGlobalGuard(tx, 'job_runner_guard');

			let openerId = options.actorId ?? null;
			if (!openerId) {
				const defaultAdmin = await tx.user.findFirst({
					where: { role: 'ADMIN', isActive: true },
					orderBy: { createdAt: 'asc' },
					select: { id: true }
				});
				openerId = defaultAdmin?.id ?? null;
			}
			if (!openerId) {
				return;
			}

			const dueAssets = await tx.asset.findMany({
				where: {
					status: { notIn: ['RETIRED', 'LOST'] },
					nextMaintenanceAt: { lte: now },
					tickets: {
						none: {
							status: { in: ['OPEN', 'IN_PROGRESS'] }
						}
					}
				},
				include: {
					category: {
						select: { name: true, maintenanceIntervalDays: true }
					}
				},
				orderBy: { id: 'asc' }
			});

			summary.evaluatedAssets = dueAssets.length;

			for (const asset of dueAssets) {
				const intervalLabel = asset.category.maintenanceIntervalDays
					? `${asset.category.maintenanceIntervalDays} hari`
					: 'jadwal berkala';
				const ticket = await tx.maintenanceTicket.create({
					data: {
						assetId: asset.id,
						kind: 'PERIODIC',
						status: 'OPEN',
						priority: 2,
						problem: `Jadwal perawatan berkala otomatis (${asset.category.name} — interval ${intervalLabel}).`,
						openedById: openerId
					}
				});

				summary.ticketsOpened += 1;
				summary.openedTicketIds.push(ticket.id);

				await writeAuditLog(tx, {
					actorId: options.actorId ?? null,
					action: 'MAINTENANCE_TICKET_OPENED',
					entityType: 'MaintenanceTicket',
					entityId: ticket.id,
					after: {
						assetId: asset.id,
						assetCode: asset.code,
						assetStatusPreserved: asset.status,
						kind: 'PERIODIC',
						status: 'OPEN',
						triggeredBy: 'PERIODIC_MAINTENANCE_JOB'
					}
				});
			}
		}, DEFAULT_TX_OPTIONS);

		const run = await recordJobRun({
			jobName: 'PERIODIC_MAINTENANCE',
			startedAt,
			ok: true,
			summary: summary as unknown as Record<string, unknown>
		});

		return { ok: true, runId: run.id, summary };
	} catch (err) {
		const msg = err instanceof Error ? err.message : 'Gagal menjalankan PERIODIC_MAINTENANCE';
		logger.error({ err: msg }, 'Scheduled job PERIODIC_MAINTENANCE failed');
		const run = await recordJobRun({
			jobName: 'PERIODIC_MAINTENANCE',
			startedAt,
			ok: false,
			summary: summary as unknown as Record<string, unknown>,
			errorText: msg
		});
		return { ok: false, runId: run.id, summary };
	}
}

/**
 * Job 3 (Harian — Bagian 14 & BR-18): Retensi berkas fisik foto bukti.
 * Menghapus berkas JPEG di `.storage/evidence/` yang sudah melewati `EVIDENCE_RETENTION_DAYS`,
 * mencatat `purgedAt` & `purgeReason = 'RETENTION_EXPIRED'`, serta menulis `AuditLog` tanpa menghapus baris `Evidence` (BR-17 & BR-18).
 */
export async function runEvidenceRetentionJob(
	options: {
		now?: Date;
		retentionDays?: number;
		actorId?: string | null;
	} = {}
): Promise<{ ok: boolean; runId: string; summary: EvidenceRetentionSummary }> {
	const startedAt = new Date();
	const now = options.now ?? startedAt;
	const rawEnvDays = parseInt(
		process.env.EVIDENCE_RETENTION_DAYS ?? env.EVIDENCE_RETENTION_DAYS ?? '365',
		10
	);
	const retentionDays = Math.max(
		1,
		options.retentionDays ?? (Number.isFinite(rawEnvDays) && rawEnvDays > 0 ? rawEnvDays : 365)
	);
	const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);

	const summary: EvidenceRetentionSummary = {
		retentionDays,
		cutoffIso: cutoff.toISOString(),
		evaluatedCount: 0,
		purgedCount: 0
	};

	try {
		const expiredEvidences = await prisma.evidence.findMany({
			where: {
				purgedAt: null,
				receivedAtServer: { lt: cutoff }
			},
			orderBy: { id: 'asc' },
			take: 200,
			select: {
				id: true,
				imageKey: true,
				receivedAtServer: true
			}
		});

		summary.evaluatedCount = expiredEvidences.length;

		for (const ev of expiredEvidences) {
			await deletePrivateEvidenceFile(ev.imageKey);

			const claimed = await prisma.$transaction(async (tx) => {
				// Urutan lock L1 (job_runner_guard) -> L4 (evidence)
				await lockGlobalGuard(tx, 'job_runner_guard');
				await lockEvidences(tx, [ev.id]);

				const res = await tx.evidence.updateMany({
					where: {
						id: ev.id,
						purgedAt: null
					},
					data: {
						purgedAt: now,
						purgeReason: 'RETENTION_EXPIRED'
					}
				});

				if (res.count > 0) {
					await writeAuditLog(tx, {
						actorId: options.actorId ?? null,
						action: 'EVIDENCE_FILE_PURGED_BY_RETENTION',
						entityType: 'Evidence',
						entityId: ev.id,
						before: { purgedAt: null },
						after: {
							imageKey: ev.imageKey,
							receivedAtServer: ev.receivedAtServer.toISOString(),
							purgedAt: now.toISOString(),
							purgeReason: 'RETENTION_EXPIRED',
							retentionDays
						}
					});
				}
				return res.count;
			}, DEFAULT_TX_OPTIONS);

			if (claimed > 0) {
				summary.purgedCount += 1;
			}
		}

		const run = await recordJobRun({
			jobName: 'EVIDENCE_RETENTION',
			startedAt,
			ok: true,
			summary: summary as unknown as Record<string, unknown>
		});

		return { ok: true, runId: run.id, summary };
	} catch (err) {
		const msg = err instanceof Error ? err.message : 'Gagal menjalankan EVIDENCE_RETENTION';
		logger.error({ err: msg }, 'Scheduled job EVIDENCE_RETENTION failed');
		const run = await recordJobRun({
			jobName: 'EVIDENCE_RETENTION',
			startedAt,
			ok: false,
			summary: summary as unknown as Record<string, unknown>,
			errorText: msg
		});
		return { ok: false, runId: run.id, summary };
	}
}

let schedulerStarted = false;

export function isBackgroundSchedulerEnabled(): boolean {
	const flag = (process.env.JOBS_ENABLED ?? env.JOBS_ENABLED ?? 'true').trim().toLowerCase();
	return flag !== 'false' && flag !== '0' && process.env.NODE_ENV !== 'test';
}

export function ensureBackgroundSchedulerStarted(): void {
	if (schedulerStarted || !isBackgroundSchedulerEnabled()) {
		return;
	}
	schedulerStarted = true;

	const hourlyTimer = setInterval(() => {
		runOverdueEscalationJob().catch((err) => {
			logger.error({ err }, 'Hourly OVERDUE_ESCALATION timer error');
		});
	}, HOUR_MS);

	const dailyTimer = setInterval(() => {
		runPeriodicMaintenanceJob().catch((err) => {
			logger.error({ err }, 'Daily PERIODIC_MAINTENANCE timer error');
		});
		runEvidenceRetentionJob().catch((err) => {
			logger.error({ err }, 'Daily EVIDENCE_RETENTION timer error');
		});
	}, DAY_MS);

	hourlyTimer.unref?.();
	dailyTimer.unref?.();
}

export async function listScheduledJobRuns(
	actor: PolicyUser | null | undefined,
	params: z.infer<typeof listScheduledJobsQuerySchema>
) {
	assertCan(actor, 'job:trigger');

	const page = Math.max(1, params.page ?? 1);
	const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 20));
	const skip = (page - 1) * pageSize;

	const where: Prisma.ScheduledJobRunWhereInput = {
		...(params.jobName ? { jobName: params.jobName } : {})
	};

	const [total, items] = await Promise.all([
		prisma.scheduledJobRun.count({ where }),
		prisma.scheduledJobRun.findMany({
			where,
			orderBy: { startedAt: 'desc' },
			skip,
			take: pageSize
		})
	]);

	return {
		items,
		schedulerActive: schedulerStarted,
		jobsEnabledEnv: isBackgroundSchedulerEnabled(),
		pagination: {
			page,
			pageSize,
			total,
			totalPages: Math.max(1, Math.ceil(total / pageSize))
		}
	};
}

export async function triggerScheduledJobByAdmin(
	actor: PolicyUser | null | undefined,
	input: z.infer<typeof triggerScheduledJobSchema>,
	ip?: string
) {
	assertCan(actor, 'job:trigger');

	const results: Record<string, unknown> = {};

	if (input.jobName === 'OVERDUE_ESCALATION' || input.jobName === 'ALL_M5') {
		results.OVERDUE_ESCALATION = await runOverdueEscalationJob();
	}
	if (input.jobName === 'PERIODIC_MAINTENANCE' || input.jobName === 'ALL_M5') {
		results.PERIODIC_MAINTENANCE = await runPeriodicMaintenanceJob({ actorId: actor.id });
	}
	if (input.jobName === 'EVIDENCE_RETENTION' || input.jobName === 'ALL_M5') {
		results.EVIDENCE_RETENTION = await runEvidenceRetentionJob({ actorId: actor.id });
	}

	await prisma.$transaction(async (tx) => {
		await writeAuditLog(tx, {
			actorId: actor.id,
			action: 'SCHEDULED_JOB_MANUAL_TRIGGER',
			entityType: 'ScheduledJobRun',
			entityId: input.jobName,
			after: {
				jobName: input.jobName,
				triggeredJobs: Object.keys(results)
			},
			ip: ip ?? null
		});
	}, DEFAULT_TX_OPTIONS);

	return {
		jobName: input.jobName,
		results
	};
}
