import { z } from 'zod';

export const supportTicketTypeSchema = z.enum(['INCIDENT', 'SERVICE_REQUEST']);
export const supportTicketStatusSchema = z.enum([
	'NEW',
	'IN_PROGRESS',
	'ON_HOLD',
	'SOLVED',
	'CLOSED',
	'CANCELLED'
]);
export const supportTicketSourceSchema = z.enum([
	'WEB_PORTAL',
	'MOBILE_APP',
	'QUICK_QR',
	'ON_BEHALF'
]);
export const ticketTaskStatusSchema = z.enum(['TODO', 'IN_PROGRESS', 'DONE', 'SKIPPED']);

export const listTicketCategoriesQuerySchema = z.object({
	onlyActive: z.enum(['true', 'false']).optional()
});

export const createTicketCategorySchema = z
	.object({
		name: z
			.string()
			.trim()
			.min(2, 'Nama kategori tiket minimal 2 karakter.')
			.max(120, 'Nama kategori tiket maksimal 120 karakter.'),
		defaultType: supportTicketTypeSchema.default('INCIDENT'),
		responseSlaMinutes: z.coerce
			.number()
			.int()
			.min(5, 'Target SLA respon minimal 5 menit.')
			.max(43_200, 'Target SLA respon maksimal 30 hari.')
			.default(60),
		resolveSlaMinutes: z.coerce
			.number()
			.int()
			.min(10, 'Target SLA penyelesaian minimal 10 menit.')
			.max(129_600, 'Target SLA penyelesaian maksimal 90 hari.')
			.default(480),
		isActive: z.boolean().default(true)
	})
	.superRefine((val, ctx) => {
		if (val.resolveSlaMinutes < val.responseSlaMinutes) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ['resolveSlaMinutes'],
				message: 'Target SLA penyelesaian tidak boleh lebih singkat daripada SLA respon pertama.'
			});
		}
	});

export const updateTicketCategorySchema = z
	.object({
		name: z.string().trim().min(2).max(120).optional(),
		defaultType: supportTicketTypeSchema.optional(),
		responseSlaMinutes: z.coerce.number().int().min(5).max(43_200).optional(),
		resolveSlaMinutes: z.coerce.number().int().min(10).max(129_600).optional(),
		isActive: z.boolean().optional()
	})
	.superRefine((val, ctx) => {
		if (
			val.responseSlaMinutes !== undefined &&
			val.resolveSlaMinutes !== undefined &&
			val.resolveSlaMinutes < val.responseSlaMinutes
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ['resolveSlaMinutes'],
				message: 'Target SLA penyelesaian tidak boleh lebih singkat daripada SLA respon pertama.'
			});
		}
	});

export const listSupportTicketsQuerySchema = z.object({
	page: z.coerce.number().int().min(1).default(1),
	pageSize: z.coerce.number().int().min(1).max(100).default(20),
	status: supportTicketStatusSchema.optional(),
	type: supportTicketTypeSchema.optional(),
	priority: z.coerce.number().int().min(1).max(3).optional(),
	categoryId: z.string().uuid().optional(),
	assignedToId: z.string().uuid().optional(),
	assetId: z.string().uuid().optional(),
	overdueSlaOnly: z.enum(['true', 'false']).optional(),
	search: z.string().trim().max(120).optional()
});

export const createSupportTicketSchema = z.object({
	categoryId: z.string().uuid('Kategori tiket wajib dipilih.'),
	type: supportTicketTypeSchema.optional(),
	priority: z.coerce.number().int().min(1).max(3).default(2),
	title: z
		.string()
		.trim()
		.min(3, 'Judul keluhan / permintaan minimal 3 karakter.')
		.max(200, 'Judul tiket maksimal 200 karakter.'),
	description: z
		.string()
		.trim()
		.min(3, 'Deskripsi keluhan / permintaan minimal 3 karakter.')
		.max(4000, 'Deskripsi tiket maksimal 4000 karakter.'),
	requesterId: z.string().uuid('ID pelapor tidak valid.').nullable().optional(),
	assignedToId: z.string().uuid('ID teknisi tidak valid.').nullable().optional(),
	assetId: z.string().uuid('ID barang tidak valid.').nullable().optional(),
	locationId: z.string().uuid('ID lokasi tidak valid.').nullable().optional(),
	source: z.enum(['WEB_PORTAL', 'MOBILE_APP', 'ON_BEHALF']).optional(),
	evidenceId: z.string().uuid('ID foto lampiran tidak valid.').nullable().optional(),
	evidenceCaption: z.string().trim().max(300).nullable().optional(),
	clientOpId: z.string().trim().min(4).max(120).nullable().optional()
});

export const updateSupportTicketSchema = z
	.object({
		assignedToId: z.string().uuid('ID teknisi tidak valid.').nullable().optional(),
		priority: z.coerce.number().int().min(1).max(3).optional(),
		status: z.enum(['IN_PROGRESS', 'ON_HOLD', 'SOLVED', 'CANCELLED']).optional(),
		solutionSummary: z.string().trim().max(3000).nullable().optional(),
		maintenanceTicketId: z.string().uuid('ID tiket perbaikan tidak valid.').nullable().optional(),
		evidenceId: z.string().uuid('ID foto lampiran tidak valid.').nullable().optional(),
		evidenceCaption: z.string().trim().max(300).nullable().optional()
	})
	.superRefine((val, ctx) => {
		if (
			val.status === 'SOLVED' &&
			(!val.solutionSummary || val.solutionSummary.trim().length < 3)
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ['solutionSummary'],
				message:
					'Ringkasan solusi penyelesaian wajib diisi minimal 3 karakter saat menandai tiket SOLVED.'
			});
		}
	});

export const confirmSupportTicketSchema = z
	.object({
		action: z.enum(['CLOSE', 'REOPEN']),
		satisfactionRating: z.coerce.number().int().min(1).max(5).nullable().optional(),
		satisfactionComment: z.string().trim().max(1000).nullable().optional(),
		reason: z.string().trim().max(1500).nullable().optional()
	})
	.superRefine((val, ctx) => {
		if (val.action === 'REOPEN' && (!val.reason || val.reason.trim().length < 3)) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ['reason'],
				message: 'Alasan pembukaan kembali (Reopen) wajib diisi minimal 3 karakter.'
			});
		}
	});

export const createTicketTaskSchema = z.object({
	title: z.string().trim().min(2, 'Judul sub-task minimal 2 karakter.').max(200),
	description: z.string().trim().max(1500).nullable().optional(),
	status: ticketTaskStatusSchema.default('TODO'),
	assigneeId: z.string().uuid('ID teknisi tidak valid.').nullable().optional(),
	spentMinutes: z.coerce.number().int().min(0).max(100_000).default(0),
	sortOrder: z.coerce.number().int().min(0).max(10_000).optional()
});

export const updateTicketTaskSchema = z.object({
	title: z.string().trim().min(2).max(200).optional(),
	description: z.string().trim().max(1500).nullable().optional(),
	status: ticketTaskStatusSchema.optional(),
	assigneeId: z.string().uuid('ID teknisi tidak valid.').nullable().optional(),
	spentMinutes: z.coerce.number().int().min(0).max(100_000).optional(),
	sortOrder: z.coerce.number().int().min(0).max(10_000).optional()
});

export const createTicketFollowupSchema = z.object({
	body: z.string().trim().min(1, 'Isi pesan tindak lanjut tidak boleh kosong.').max(4000),
	isPrivate: z.boolean().default(false),
	evidenceId: z.string().uuid('ID foto lampiran tidak valid.').nullable().optional()
});

export const outageSeveritySchema = z.enum(['INFO', 'DEGRADED', 'MAJOR_OUTAGE']);
export const outageStatusSchema = z.enum(['ACTIVE', 'RESOLVED']);

export const listOutagesQuerySchema = z.object({
	page: z.coerce.number().int().min(1).default(1),
	pageSize: z.coerce.number().int().min(1).max(100).default(20),
	status: outageStatusSchema.optional(),
	severity: outageSeveritySchema.optional(),
	search: z.string().trim().max(120).optional()
});

export const createOutageSchema = z.object({
	title: z
		.string()
		.trim()
		.min(3, 'Judul pengumuman gangguan minimal 3 karakter.')
		.max(200, 'Judul pengumuman maksimal 200 karakter.'),
	message: z
		.string()
		.trim()
		.min(3, 'Pesan gangguan minimal 3 karakter.')
		.max(3000, 'Pesan gangguan maksimal 3000 karakter.'),
	serviceName: z
		.string()
		.trim()
		.min(2, 'Nama layanan terdampak wajib diisi.')
		.max(150, 'Nama layanan maksimal 150 karakter.'),
	vendorName: z.string().trim().max(150).nullable().optional(),
	severity: outageSeveritySchema.default('MAJOR_OUTAGE'),
	showBanner: z.boolean().default(true),
	startedAt: z.string().trim().min(8).optional(),
	estimatedUpAt: z.string().trim().min(8).nullable().optional(),
	rootCauseNote: z.string().trim().max(3000).nullable().optional()
});

export const updateOutageSchema = z.object({
	title: z.string().trim().min(3).max(200).optional(),
	message: z.string().trim().min(3).max(3000).optional(),
	serviceName: z.string().trim().min(2).max(150).optional(),
	vendorName: z.string().trim().max(150).nullable().optional(),
	severity: outageSeveritySchema.optional(),
	status: outageStatusSchema.optional(),
	showBanner: z.boolean().optional(),
	startedAt: z.string().trim().min(8).optional(),
	estimatedUpAt: z.string().trim().min(8).nullable().optional(),
	resolvedAt: z.string().trim().min(8).nullable().optional(),
	rootCauseNote: z.string().trim().max(3000).nullable().optional()
});

export const submitQuickReportSchema = z
	.object({
		guestReporterName: z
			.string()
			.trim()
			.min(2, 'Nama pelapor wajib diisi minimal 2 karakter.')
			.max(120, 'Nama pelapor maksimal 120 karakter.'),
		guestReporterNik: z
			.string()
			.trim()
			.max(60, 'NIK / Divisi maksimal 60 karakter.')
			.nullable()
			.optional(),
		guestReporterContact: z
			.string()
			.trim()
			.max(100, 'Kontak WA / Ekstensi maksimal 100 karakter.')
			.nullable()
			.optional(),
		categoryId: z.string().uuid('Kategori kendala wajib dipilih.'),
		type: supportTicketTypeSchema.optional(),
		title: z
			.string()
			.trim()
			.min(3, 'Judul singkat kendala minimal 3 karakter.')
			.max(200, 'Judul kendala maksimal 200 karakter.'),
		description: z
			.string()
			.trim()
			.min(3, 'Rincian kendala minimal 3 karakter.')
			.max(4000, 'Rincian kendala maksimal 4000 karakter.'),
		imageBase64: z.string().trim().nullable().optional(),
		mimeType: z.string().trim().max(80).optional()
	})
	.superRefine((val, ctx) => {
		const hasNik = Boolean(val.guestReporterNik && val.guestReporterNik.trim().length >= 2);
		const hasContact = Boolean(
			val.guestReporterContact && val.guestReporterContact.trim().length >= 3
		);
		if (!hasNik && !hasContact) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ['guestReporterContact'],
				message:
					'Mohon isi minimal salah satu: NIK/Divisi atau Nomor WhatsApp/Ekstensi agar tim IT dapat mengonfirmasi.'
			});
		}
	});
