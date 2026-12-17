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

const claimType = z.enum(['WARRANTY', 'PAID']);
const label = z
	.string()
	.trim()
	.min(1)
	.max(160)
	.regex(/^[^\r\n]+$/);
const cost = z
	.union([
		z.number(),
		z
			.string()
			.trim()
			.regex(/^\d+(?:\.\d{1,2})?$/)
			.transform(Number)
	])
	.pipe(z.number().finite().nonnegative().max(999_999_999_999));

export const startMaintenanceTicketSchema = z
	.object({
		handler: maintenanceHandlerSchema,
		vendorId: z.string().uuid().nullish(),
		claimType: claimType.nullish(),
		rmaNumber: label.nullish(),
		sentToVendorAt: z.string().trim().min(8).nullish(),
		expectedDoneAt: z.string().trim().min(8).nullish()
	})
	.refine((v) => v.handler !== 'VENDOR' || (v.vendorId && v.claimType), {
		message: 'Pilih vendor aktif dan jenis klaim.'
	});

export const updateRmaSchema = z
	.object({
		rmaNumber: label.nullish(),
		claimType: claimType.optional(),
		carrierName: label.nullish(),
		carrierCompany: label.nullish(),
		trackingNumber: label.nullish(),
		serviceWarrantyExpiresAt: z.string().datetime({ offset: true }).nullish(),
		cost: cost.nullish(),
		costDetails: z.string().trim().max(2000).nullish(),
		receiptEvidenceId: z.string().uuid().optional()
	})
	.strict()
	.refine((v) => Object.keys(v).length > 0, 'Tidak ada perubahan.');

const trip = z.object({
	carrierName: label,
	carrierCompany: label.nullish(),
	origin: label,
	destination: label
});
export const issueGatePassSchema = z.discriminatedUnion('direction', [
	trip.extend({ direction: z.literal('OUT') }).strict(),
	trip
		.extend({
			direction: z.literal('IN'),
			returnedFromVendorAt: z.string().datetime({ offset: true })
		})
		.strict()
]);

export const completeMaintenanceTicketSchema = z.object({
	outcome: maintenanceOutcomeSchema,
	cost: cost.nullish(),
	result: z
		.string()
		.trim()
		.min(3, 'Catatan hasil perbaikan dan uji fungsi wajib diisi minimal 3 karakter.')
		.max(2000)
});
