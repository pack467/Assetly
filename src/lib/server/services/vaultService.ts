import { env } from '$env/dynamic/private';
import { z } from 'zod';
import { keyring, seal, unseal } from '../../../../scripts/vault-crypto.mjs';
import { verifyTotpCodeWithStep } from '$lib/server/auth/totp';
import { runInTx, writeAuditLog, type DbTx } from '$lib/server/audit';
import { assertCan, type PolicyUser } from '$lib/server/policy';
import { lockUsers, lockAssetSecret } from '$lib/server/locks';
import { logger } from '$lib/server/logger';
import { AppError } from '$lib/shared/errors';
import { kinds, reasons, type VaultValue, type VaultKind } from '$lib/shared/vault';

type Operation = 'metadata' | 'write' | 'reveal';
export interface VaultRequest {
	actor: PolicyUser | null;
	sessionId: string | null;
	assetId: string;
	ip: string;
	url: URL;
	request: Request;
	kind?: string;
}

const password = z.string().min(1).max(1024);
const values = {
	BITLOCKER_RECOVERY_KEY: z
		.string()
		.max(64)
		.regex(/^(?:\d{48}|\d{6}(?:[- ]\d{6}){7})$/)
		.transform((v) => v.replace(/[- ]/g, '')),
	BIOS_UEFI_PASSWORD: password,
	LOCAL_ADMIN: z.object({ username: z.string().trim().min(1).max(128), password }).strict()
};
const auth = z
	.object({ totpCode: z.string().regex(/^\d{6}$/), reasonCode: z.enum(reasons) })
	.strict();
const write = auth.extend({
	expectedRevision: z.number().int().min(0).max(2147483646),
	secretValue: z.unknown()
});
const unavailable = () => new AppError('INTERNAL_ERROR', 'Brankas tidak tersedia.', undefined, 503);
const invalid = () =>
	new AppError('VALIDATION_ERROR', 'Periksa jenis, alasan dan format data brankas.');
const denied = () =>
	new AppError('UNAUTHENTICATED', 'Sesi atau kode verifikasi tidak valid. Gunakan kode baru.');

// Reservasi sebelum operasi async mencegah percobaan paralel melewati batas.
const attempts = new Map<string, { count: number; until: number }>();
function reserve(userId: string, ip: string) {
	const now = Date.now();
	for (const [k, v] of attempts) if (v.until <= now) attempts.delete(k);
	const buckets = [
		['user:' + userId, 5],
		['ip:' + ip, 20]
	] as const;
	const entries = buckets.map(([k, max]) => {
		const entry = attempts.get(k) ?? { count: 0, until: now + 900000 };
		if (entry.count >= max || attempts.size >= 10000)
			throw new AppError('RATE_LIMITED', 'Terlalu banyak percobaan brankas.', {
				retryAfterSec: Math.ceil((entry.until - now) / 1000)
			});
		return { k, entry };
	});
	for (const { k, entry } of entries) {
		entry.count++;
		attempts.set(k, entry);
	}
	return () => {
		for (const { k, entry } of entries)
			if (--entry.count === 0 && attempts.get(k) === entry) attempts.delete(k);
	};
}

async function verifyActor(tx: DbTx, ctx: VaultRequest, userId: string, operation: Operation) {
	await lockUsers(tx, [userId]);
	const user = await tx.user.findUnique({
		where: { id: userId },
		select: { id: true, role: true, isActive: true, mfaSecret: true }
	});
	assertCan(user, `asset_secret:${operation}`);
	if (!ctx.sessionId || !user.mfaSecret) throw denied();
	const session = await tx.$queryRaw<
		{ id: string }[]
	>`SELECT id FROM "Session" WHERE id=${ctx.sessionId} AND "userId"=${userId} AND "revokedAt" IS NULL AND "expiresAt">${new Date()} FOR SHARE`;
	if (!session.length) throw denied();
	return user.mfaSecret;
}

async function claimTotp(tx: DbTx, id: string, mfaSecret: string, token: string) {
	const { matchedStep } = verifyTotpCodeWithStep(mfaSecret, token);
	if (matchedStep === null) throw denied();
	const { count } = await tx.user.updateMany({
		where: {
			id,
			role: 'ADMIN',
			isActive: true,
			mfaSecret,
			OR: [{ lastTotpStep: null }, { lastTotpStep: { lt: matchedStep } }]
		},
		data: { lastTotpStep: matchedStep }
	});
	if (count !== 1) throw denied();
}

function parseValue(kind: VaultKind, input: unknown): VaultValue {
	const parsed = values[kind].safeParse(input);
	if (!parsed.success) throw invalid();
	return parsed.data;
}

async function execute(ctx: VaultRequest, operation: Operation) {
	const { actor, assetId, request, url, ip } = ctx;
	assertCan(actor, `asset_secret:${operation}`);
	if (
		request.headers.has('authorization') ||
		request.headers.has('x-app-version') ||
		(request.headers.has('origin') && request.headers.get('origin') !== url.origin)
	)
		throw new AppError('FORBIDDEN', 'Gunakan Web Admin.');
	if (
		process.env.NODE_ENV === 'production' &&
		url.protocol !== 'https:' &&
		!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
	)
		throw new AppError('FORBIDDEN', 'HTTPS wajib.');
	if (!z.string().uuid().safeParse(assetId).success || url.search) throw invalid();
	const release = operation === 'metadata' ? undefined : reserve(actor.id, ip);
	const ring = keyring({
		ASSET_VAULT_MASTER_KEY: process.env.ASSET_VAULT_MASTER_KEY ?? env.ASSET_VAULT_MASTER_KEY,
		ASSET_VAULT_KEY_VERSION: process.env.ASSET_VAULT_KEY_VERSION ?? env.ASSET_VAULT_KEY_VERSION
	});
	let input: unknown;
	if (operation !== 'metadata') {
		if (
			request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json' ||
			Number(request.headers.get('content-length')) > 16384
		)
			throw invalid();
		const body = await request.text();
		if (Buffer.byteLength(body) > 16384) throw invalid();
		try {
			input = JSON.parse(body);
		} catch {
			throw invalid();
		}
	}
	const result = await runInTx(undefined, async (tx) => {
		const mfa = await verifyActor(tx, ctx, actor.id, operation);
		if (!(await tx.asset.count({ where: { id: assetId } })))
			throw new AppError('NOT_FOUND', 'Aset tidak ditemukan.');
		if (operation === 'metadata') {
			const items = await tx.assetSecret.findMany({
				where: { assetId },
				select: { kind: true, revision: true, updatedAt: true },
				orderBy: { kind: 'asc' }
			});
			return { items };
		}
		const parsedKind = z.enum(kinds).safeParse(ctx.kind);
		if (!parsedKind.success) throw invalid();
		const kind = parsedKind.data;
		const payload = operation === 'write' ? write.safeParse(input) : null;
		const parsed = payload ?? auth.safeParse(input);
		if (!parsed.success) throw invalid();
		const { reasonCode, totpCode } = parsed.data;
		await claimTotp(tx, actor.id, mfa, totpCode);
		await lockAssetSecret(tx, assetId);
		const old = await tx.assetSecret.findUnique({ where: { assetId_kind: { assetId, kind } } });
		const audit = { actorId: actor.id, entityType: 'AssetSecret', ip };
		if (payload?.success) {
			const value = parseValue(kind, payload.data.secretValue);

			if ((old?.revision ?? 0) !== payload.data.expectedRevision)
				throw new AppError('DUPLICATE_OPERATION', 'Revisi berubah. Muat ulang brankas.');
			if (old) unseal(ring, old).fill(0);
			const meta = {
				assetId,
				kind,
				keyVersion: ring.active,
				revision: payload.data.expectedRevision + 1
			};
			const bytes = Buffer.from(JSON.stringify(value));
			let encrypted;
			try {
				encrypted = seal(ring, meta, bytes);
			} finally {
				bytes.fill(0);
			}
			const data = { ...meta, ...encrypted, updatedById: actor.id };
			const select = { id: true, kind: true, revision: true, updatedAt: true } as const;
			const row = old
				? await tx.assetSecret.update({
						where: { id: old.id, revision: old.revision },
						data,
						select
					})
				: await tx.assetSecret.create({ data, select });
			await writeAuditLog(tx, {
				...audit,
				action: old ? 'ASSET_SECRET_UPDATED' : 'ASSET_SECRET_CREATED',
				entityId: row.id,
				after: { assetId, kind, revision: row.revision, reasonCode }
			});
			return { kind, revision: row.revision, updatedAt: row.updatedAt };
		}
		if (operation !== 'reveal') throw invalid();
		if (!old) throw new AppError('NOT_FOUND', 'Data brankas tidak ditemukan.');
		const bytes = unseal(ring, old);
		try {
			const secretValue = parseValue(kind, JSON.parse(bytes.toString('utf8')));
			await writeAuditLog(tx, {
				...audit,
				action: 'ASSET_SECRET_REVEALED',
				entityId: old.id,
				after: { assetId, kind, revision: old.revision, reasonCode }
			});
			return { secretValue };
		} finally {
			bytes.fill(0);
		}
	});
	// runInTx baru selesai setelah COMMIT. Jangan buat respons dari callback transaksi.
	release?.();
	return result;
}

export async function accessVault(ctx: VaultRequest, operation: Operation) {
	try {
		return await execute(ctx, operation);
	} catch (error) {
		const safe = error instanceof AppError ? error : unavailable();
		logger.warn(
			{ operation, status: safe.status, userId: ctx.actor?.id },
			'Akses brankas ditolak atau gagal'
		);
		throw safe;
	}
}
