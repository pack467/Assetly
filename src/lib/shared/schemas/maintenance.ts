import { z } from 'zod';

export const maintenanceKindSchema = z.enum(['REPAIR', 'PERIODIC']);
export const maintenanceStatusSchema = z.enum(['OPEN', 'IN_PROGRESS', 'DONE']);
export const maintenanceHandlerSchema = z.enum(['INTERNAL', 'VENDOR']);
export const maintenanceOutcomeSchema = z.enum(['REPAIRED', 'RETIRED']);

export const listMaintenanceTicketsQuerySchema = z.object({
	page: z.coerce.number().int().min(1).default(1),
	pageSize: z.coerce.number().int().min(1).max(100).default(20),
	status: maintenanceStatusSchema.optional(),
	kind: maintenanceKindSchema.optional(),
	assetId: z.string().uuid('ID barang tidak valid.').optional(),
	search: z.string().trim().max(120).optional()
});

export const createMaintenanceTicketSchema = z.object({
	assetId: z.string().uuid('ID barang tidak valid.'),
	kind: maintenanceKindSchema.default('REPAIR'),
	problem: z
		.string()
		.trim()
		.min(3, 'Deskripsi kerusakan / jadwal perawatan wajib diisi minimal 3 karakter.')
		.max(2000),
	priority: z.coerce.number().int().min(1).max(3).default(2),
	sourceLoanItemId: z.string().uuid('ID item peminjaman sumber tidak valid.').nullable().optional(),
	supportTicketId: z.string().uuid('ID tiket helpdesk tidak valid.').nullable().optional(),
	expectedDoneAt: z.string().trim().min(8).nullable().optional()
});

export const startMaintenanceTicketSchema = z
	.object({
		handler: maintenanceHandlerSchema,
		vendorName: z.string().trim().max(200).nullable().optional(),
		sentToVendorAt: z.string().trim().min(8).nullable().optional(),
		expectedDoneAt: z.string().trim().min(8).nullable().optional()
	})
	.superRefine((val, ctx) => {
		if (val.handler === 'VENDOR' && (!val.vendorName || val.vendorName.trim().length < 2)) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ['vendorName'],
				message: 'Nama vendor wajib diisi minimal 2 karakter saat memilih perbaikan melalui Vendor.'
			});
		}
	});

export const completeMaintenanceTicketSchema = z.object({
	outcome: maintenanceOutcomeSchema,
	cost: z.coerce
		.number()
		.min(0, 'Biaya perbaikan tidak boleh negatif.')
		.max(999_999_999_999, 'Nilai biaya perbaikan melebihi batas.')
		.nullable()
		.optional(),
	result: z
		.string()
		.trim()
		.min(3, 'Catatan hasil perbaikan dan uji fungsi wajib diisi minimal 3 karakter.')
		.max(2000)
});
