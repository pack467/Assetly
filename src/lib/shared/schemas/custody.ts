import { z } from 'zod';
import { paginationQuerySchema } from './master';

const singleLine = z
	.string()
	.trim()
	.min(1)
	.max(160)
	.regex(/^[^\r\n]+$/, 'Tidak boleh memuat karakter baris baru.');

export const custodyStateSchema = z.enum([
	'WITH_EMPLOYEE',
	'IN_SERVICE',
	'READY_FOR_HANDOFF',
	'CLOSED'
]);

export const custodyEndSchema = z.enum(['RETURNED', 'LOST', 'RETIRED']);

export const custodyEventKindSchema = z.enum([
	'ISSUE',
	'RETURN',
	'SERVICE_IN',
	'SERVICE_OUT',
	'LOST',
	'RETIRED'
]);

export const listEmployeesQuerySchema = paginationQuerySchema.extend({
	search: z.string().trim().max(160).optional(),
	departmentId: z.string().uuid('ID departemen tidak valid.').optional(),
	isActive: z.enum(['true', 'false']).optional(),
	hasProfile: z.enum(['true', 'false']).optional(),
	hasActiveCustody: z.enum(['true', 'false']).optional()
});

export const updateEmployeeProfileSchema = z
	.object({
		employeeCode: z
			.string()
			.transform((s) => s.trim())
			.pipe(
				z
					.string()
					.min(1, 'NIK / kode karyawan tidak boleh kosong.')
					.max(60, 'NIK / kode karyawan maksimal 60 karakter.')
					.regex(/^[^\r\n]+$/, 'NIK tidak boleh memuat baris baru.')
			)
			.nullable()
			.optional(),
		jobTitle: z
			.string()
			.transform((s) => s.trim())
			.pipe(
				z
					.string()
					.min(2, 'Jabatan minimal 2 karakter.')
					.max(120, 'Jabatan maksimal 120 karakter.')
					.regex(/^[^\r\n]+$/, 'Jabatan tidak boleh memuat baris baru.')
			)
			.nullable()
			.optional(),
		departmentId: z.string().uuid('ID departemen tidak valid.').nullable().optional(),
		expectedUpdatedAt: z.string().datetime({ offset: true }).optional()
	})
	.strict()
	.refine(
		(v) => v.employeeCode !== undefined || v.jobTitle !== undefined || v.departmentId !== undefined,
		{ message: 'Minimal satu field profil karyawan wajib dikirim.' }
	);

export const custodyIssueAccessoryInputSchema = z
	.object({
		name: singleLine.max(100),
		deliveredQty: z.number().int().min(0).max(100),
		condition: z.enum(['NORMAL', 'DAMAGED']).default('NORMAL')
	})
	.strict();

export const custodyReturnAccessoryInputSchema = z
	.object({
		name: singleLine.max(100),
		returnedQty: z.number().int().min(0).max(100),
		condition: z.enum(['NORMAL', 'DAMAGED']).default('NORMAL')
	})
	.strict();

export const listAssetAssignmentsQuerySchema = paginationQuerySchema.extend({
	employeeId: z.string().uuid('ID karyawan tidak valid.').optional(),
	assetId: z.string().uuid('ID barang tidak valid.').optional(),
	state: custodyStateSchema.optional(),
	openOnly: z.enum(['true', 'false']).optional(),
	search: z.string().trim().max(160).optional()
});

export const issueAssetAssignmentSchema = z
	.object({
		clientOpId: singleLine.min(4).max(160),
		assetId: z.string().uuid('ID barang tidak valid.'),
		assetVersion: z.number().int().min(0, 'Versi barang wajib non-negatif.'),
		employeeId: z.string().uuid('ID karyawan tidak valid.'),
		locationId: z.string().uuid('ID lokasi resmi tidak valid.').nullable().optional(),
		condition: z.literal('NORMAL').default('NORMAL'),
		evidenceId: z.string().uuid('Foto bukti penyerahan (CUSTODY_ISSUE) wajib disertakan.'),
		accessories: z.array(custodyIssueAccessoryInputSchema).max(50).optional(),
		note: z.string().trim().max(1000).nullable().optional()
	})
	.strict();

export const returnAssetAssignmentSchema = z
	.object({
		clientOpId: singleLine.min(4).max(160),
		assignmentVersion: z.number().int().min(0).optional(),
		assetVersion: z.number().int().min(0).optional(),
		locationId: z.string().uuid('ID lokasi resmi tidak valid.').nullable().optional(),
		condition: z.enum(['NORMAL', 'DAMAGED']),
		evidenceId: z.string().uuid('Foto bukti pengembalian (CUSTODY_RETURN) wajib disertakan.'),
		damageEvidenceId: z
			.string()
			.uuid('Foto detail kerusakan (CUSTODY_DAMAGE) tidak valid.')
			.nullable()
			.optional(),
		accessories: z.array(custodyReturnAccessoryInputSchema).max(50).optional(),
		missingAccessoryDecisionRef: singleLine.min(3).max(160).nullable().optional(),
		note: z.string().trim().max(1000).nullable().optional()
	})
	.strict();

export const declareCustodyLostSchema = z
	.object({
		clientOpId: singleLine.min(4).max(160),
		assignmentVersion: z.number().int().min(0).optional(),
		assetVersion: z.number().int().min(0).optional(),
		decisionRef: singleLine.min(
			3,
			'Referensi keputusan kehilangan wajib diisi minimal 3 karakter.'
		),
		note: z
			.string()
			.trim()
			.min(5, 'Alasan / kronologi kehilangan wajib diisi minimal 5 karakter.')
			.max(1000)
	})
	.strict();

export const handoffCustodyServiceOutSchema = z
	.object({
		clientOpId: singleLine.min(4).max(160),
		assignmentVersion: z.number().int().min(0).optional(),
		ticketId: z.string().uuid('ID tiket perbaikan selesai wajib disertakan.'),
		locationId: z.string().uuid('ID lokasi resmi tidak valid.').nullable().optional(),
		condition: z.literal('NORMAL').default('NORMAL'),
		evidenceId: z
			.string()
			.uuid('Foto bukti serah ulang pascaservis (CUSTODY_SERVICE_OUT) wajib disertakan.'),
		note: z.string().trim().max(1000).nullable().optional()
	})
	.strict();
