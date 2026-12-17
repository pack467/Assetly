import { z } from 'zod';

export const notificationChannelSchema = z.enum(['IN_APP', 'TELEGRAM', 'WHATSAPP']);
export const notificationStatusSchema = z.enum(['PENDING', 'SENT', 'FAILED', 'SKIPPED']);

export const listNotificationsQuerySchema = z.object({
	page: z.coerce.number().int().min(1).default(1),
	pageSize: z.coerce.number().int().min(1).max(100).default(20),
	status: notificationStatusSchema.optional(),
	channel: notificationChannelSchema.optional(),
	eventType: z.string().trim().max(80).optional()
});

export const sendTestNotificationSchema = z.object({
	channel: notificationChannelSchema.default('IN_APP'),
	destination: z.string().trim().max(120).nullable().optional(),
	subject: z.string().trim().max(160).nullable().optional(),
	message: z
		.string()
		.trim()
		.min(3, 'Isi pesan uji notifikasi minimal 3 karakter.')
		.max(2000)
		.default('Uji koneksi NotificationService ITAM')
});

export const scheduledJobNameSchema = z.enum([
	'OVERDUE_ESCALATION',
	'PERIODIC_MAINTENANCE',
	'EVIDENCE_RETENTION',
	'TICKET_SLA_CHECK',
	'WARRANTY_EXPIRY',
	'LICENSE_EXPIRY',
	'LOW_STOCK',
	'ALL_M5'
]);

export const listScheduledJobsQuerySchema = z.object({
	page: z.coerce.number().int().min(1).default(1),
	pageSize: z.coerce.number().int().min(1).max(100).default(20),
	jobName: z.string().trim().max(80).optional()
});

export const triggerScheduledJobSchema = z.object({
	jobName: scheduledJobNameSchema.default('ALL_M5')
});

export const riskLevelFilterSchema = z.enum(['NORMAL', 'NEEDS_REVIEW', 'SUSPICIOUS']);

export const listRiskEvidencesQuerySchema = z.object({
	page: z.coerce.number().int().min(1).default(1),
	pageSize: z.coerce.number().int().min(1).max(100).default(30),
	riskLevel: riskLevelFilterSchema.optional(),
	reason: z.string().trim().max(80).optional(),
	purpose: z.enum(['CHECKOUT', 'RETURN', 'DAMAGE', 'HANDOVER', 'MAINTENANCE', 'TICKET']).optional(),
	userId: z.string().uuid().optional(),
	locationId: z.string().uuid().optional(),
	onlyWithCoords: z.enum(['true', 'false']).optional(),
	from: z.string().trim().max(40).optional(),
	to: z.string().trim().max(40).optional()
});

export const reportKindSchema = z.enum([
	'loans',
	'overdue',
	'risk',
	'maintenance',
	'shifts',
	'assets'
]);

export const reportFormatSchema = z.enum(['json', 'csv', 'xlsx', 'pdf']);

export const reportQuerySchema = z.object({
	format: reportFormatSchema.default('json'),
	from: z.string().trim().max(40).optional(),
	to: z.string().trim().max(40).optional(),
	locationId: z.string().uuid().optional(),
	categoryId: z.string().uuid().optional(),
	userId: z.string().uuid().optional(),
	status: z.string().trim().max(40).optional(),
	page: z.coerce.number().int().min(1).default(1),
	pageSize: z.coerce.number().int().min(1).max(500).default(100)
});
