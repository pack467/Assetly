import { z } from 'zod';

export const kinds = [
	'SOFTWARE',
	'DOMAIN',
	'SSL',
	'CLOUD_VPS',
	'HOSTING',
	'ISP',
	'PRINTER_RENTAL',
	'VENDOR_MAINTENANCE'
] as const;
export const tierNames = ['H-30', 'H-14', 'H-7', 'H-0'] as const;
export const windows = [...tierNames, 'EXPIRED', 'UPCOMING', 'PERPETUAL'] as const;

// K4: identifiers and administrative text only. Never echo the offending substring.
export function administrative(value: string) {
	const s = value.normalize('NFKC');
	if (
		/-----BEGIN|(?:[A-Z0-9]{5}[-\s]){4}[A-Z0-9]{5}|(?:product.?key|license.?key|activation.?code|private.?key|password|secret|token)\s*[:=]|ssh-(rsa|ed25519)|bearer\s+|[\p{Cc}\p{Cf}]/iu.test(
			s
		)
	)
		return false;
	return !(s.match(/[a-zA-Z0-9+/_=-]{20,}/g) ?? []).some((token) => {
		const frequencies = new Map<string, number>();
		for (const char of token) frequencies.set(char, (frequencies.get(char) ?? 0) + 1);
		let entropy = 0;
		for (const count of frequencies.values()) {
			const p = count / token.length;
			entropy -= p * Math.log2(p);
		}
		return (
			entropy >= 3.9 ||
			/^[a-f0-9]{24,}$/i.test(token) ||
			(token.length >= 28 && entropy >= 3.5) ||
			(entropy >= 3.3 && /[a-z]/.test(token) && /[A-Z]/.test(token) && /\d/.test(token))
		);
	});
}
const text = (max: number) => z.string().trim().min(1).max(max).refine(administrative);
const version = z.number().int().nonnegative().max(2147483646);
const date = z
	.string()
	.date()
	.refine((v) => !v.startsWith('0000'));
const key = z.string().uuid();
const fields = z
	.object({
		name: text(120),
		vendorId: key.nullish(),
		referenceNo: text(80).nullish(),
		startsOn: date.nullish(),
		seatLimit: z.number().int().positive().max(2147483647).nullish(),
		isActive: z.boolean().optional()
	})
	.strict();
export const createContractSchema = fields
	.extend({
		clientOpId: key,
		kind: z.enum(kinds),
		code: z
			.string()
			.trim()
			.regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,47}$/)
			.refine(administrative),
		expiresOn: date.nullish()
	})
	.superRefine((v, ctx) => {
		if (
			(v.kind === 'SOFTWARE') !== (v.seatLimit != null) ||
			(v.kind !== 'SOFTWARE' && !v.expiresOn) ||
			(v.startsOn && v.expiresOn && v.startsOn > v.expiresOn)
		)
			ctx.addIssue({ code: 'custom', message: 'Periksa kuota dan tanggal kontrak.' });
	});
export const patchContractSchema = fields
	.partial()
	.extend({ version })
	.refine((v) => Object.keys(v).length > 1);
export const renewContractSchema = z.object({ clientOpId: key, version, expiresOn: date }).strict();
export const assignSeatSchema = z
	.object({ clientOpId: key, userId: key.nullish(), assetId: key.nullish() })
	.strict()
	.refine((v) => Boolean(v.userId) !== Boolean(v.assetId));
export const releaseSeatSchema = z.object({ clientOpId: key, releaseReason: text(240) }).strict();
export const pages = z
	.object({
		page: z.coerce.number().int().min(1).max(1000000).default(1),
		pageSize: z.coerce.number().int().min(1).max(100).default(20)
	})
	.strict();
export const contractFilters = pages.extend({
	kind: z.enum(kinds).optional(),
	vendorId: key.optional(),
	isActive: z.enum(['true', 'false']).optional(),
	window: z.enum(windows).optional()
});
