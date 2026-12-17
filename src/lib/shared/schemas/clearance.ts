import { z } from 'zod';
import { administrative, pages } from './license';

export const accessKinds = [
	'EMAIL',
	'ERP',
	'FILE_SERVER_NAS',
	'VPN',
	'WIFI_MAC',
	'ATTENDANCE',
	'DOOR_ACCESS',
	'SAAS',
	'OTHER'
] as const;
const label = z
	.string()
	.trim()
	.min(1)
	.max(150)
	.refine(
		(s) =>
			administrative(s) &&
			!/\b(?:pass(?:word|wd)?|pwd|sandi|pin|t?otp|token|recovery.?code|secret|fingerprint.?template|private.?key|api.?key)\s*(?:[:=]|\s+\S)|(?:password|passwd|secret|otp|pin)\d{3,}|otpauth:|(?:^|\s)(?:ghp_|sk-|eyJ)[\w-]{8,}|:\/\/[^/\s]+:[^/\s]+@/i.test(
				s.normalize('NFKC')
			)
	);
const command = z.object({ clientOpId: z.string().uuid() }).strict();
export const grantSchema = command
	.extend({
		kind: z.enum(accessKinds),
		accountIdentifier: label,
		systemName: label,
		accessScope: label
	})
	.transform((v, ctx) => {
		if (v.kind !== 'WIFI_MAC') return v;
		if (
			!/^(?:[a-f\d]{12}|(?:[a-f\d]{2}[:-]){5}[a-f\d]{2}|(?:[a-f\d]{4}\.){2}[a-f\d]{4})$/i.test(
				v.accountIdentifier
			)
		) {
			ctx.addIssue({ code: 'custom', message: 'Alamat MAC tidak valid.' });
			return z.NEVER;
		}
		return {
			...v,
			accountIdentifier: v.accountIdentifier
				.replace(/[.:-]/g, '')
				.toUpperCase()
				.match(/../g)!
				.join(':')
		};
	});
export const revokeSchema = command.extend({ revocationRef: label });
const reason = z.enum(['TRANSFER', 'RESIGN']);
export const openSchema = command
	.extend({ employeeId: z.string().uuid(), reason, toDepartmentId: z.string().uuid().nullish() })
	.refine((v) => (v.reason === 'TRANSFER') === !!v.toDepartmentId);
export const finalizeSchema = command.extend({
	version: z.number().int().nonnegative().optional()
});
export const cancelSchema = finalizeSchema.extend({ cancelReason: label });
export const listSchema = pages.extend({
	state: z.enum(['OPEN', 'CANCELLED', 'FINALIZED']).optional(),
	reason: reason.optional(),
	search: z.string().trim().max(120).optional(),
	employeeId: z.string().uuid().optional()
});
