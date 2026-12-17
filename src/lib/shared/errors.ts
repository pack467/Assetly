import { isHttpError, json } from '@sveltejs/kit';
import { Prisma } from '@prisma/client';
import { ZodError } from 'zod';
import { stripErrorDetailsFields } from '$lib/server/vaultRedaction';
import { logger } from '$lib/server/logger';

export type ErrorCode =
	| 'UNAUTHENTICATED'
	| 'FORBIDDEN'
	| 'VALIDATION_ERROR'
	| 'NOT_FOUND'
	| 'ASSET_NOT_AVAILABLE'
	| 'ASSET_REQUIRES_APPROVAL'
	| 'ALREADY_BORROWED_CONFLICT'
	| 'INVALID_STATUS_TRANSITION'
	| 'DUPLICATE_OPERATION'
	| 'MOCK_LOCATION_BLOCKED'
	| 'EVIDENCE_REQUIRED'
	| 'USER_HOLDS_ASSETS'
	| 'RATE_LIMITED'
	| 'APP_UPDATE_REQUIRED'
	| 'INTERNAL_ERROR';

const DEFAULT_STATUS_BY_CODE: Record<ErrorCode, number> = {
	UNAUTHENTICATED: 401,
	FORBIDDEN: 403,
	VALIDATION_ERROR: 400,
	NOT_FOUND: 404,
	ASSET_NOT_AVAILABLE: 409,
	ASSET_REQUIRES_APPROVAL: 403,
	ALREADY_BORROWED_CONFLICT: 409,
	INVALID_STATUS_TRANSITION: 422,
	DUPLICATE_OPERATION: 409,
	MOCK_LOCATION_BLOCKED: 422,
	EVIDENCE_REQUIRED: 400,
	USER_HOLDS_ASSETS: 409,
	RATE_LIMITED: 429,
	APP_UPDATE_REQUIRED: 426,
	INTERNAL_ERROR: 500
};

export class AppError extends Error {
	public readonly code: ErrorCode;
	public readonly status: number;
	public readonly details?: Record<string, unknown>;

	constructor(
		code: ErrorCode,
		message: string,
		details?: Record<string, unknown>,
		status?: number
	) {
		super(message);
		this.name = 'AppError';
		this.code = code;
		this.status = status ?? DEFAULT_STATUS_BY_CODE[code] ?? 500;
		this.details = details;
	}
}

function mapHttpStatusToErrorCode(status: number): ErrorCode {
	if (status === 401) return 'UNAUTHENTICATED';
	if (status === 403) return 'FORBIDDEN';
	if (status === 404) return 'NOT_FOUND';
	if (status === 409) return 'DUPLICATE_OPERATION';
	if (status === 426) return 'APP_UPDATE_REQUIRED';
	if (status === 429) return 'RATE_LIMITED';
	if (status >= 400 && status < 500) return 'VALIDATION_ERROR';
	return 'INTERNAL_ERROR';
}

function defaultClientHttpErrorMessage(status: number): string {
	if (status === 413)
		return 'Ukuran permintaan atau berkas melebihi batas maksimum yang diizinkan.';
	if (status === 401) return 'Sesi login tidak valid.';
	if (status === 403) return 'Akses ditolak.';
	if (status === 404) return 'Sumber daya tidak ditemukan.';
	if (status === 429) return 'Terlalu banyak permintaan. Silakan coba lagi beberapa saat lagi.';
	return 'Permintaan tidak valid.';
}

function extractFrameworkHttpStatus(err: unknown): number | null {
	if (isHttpError(err)) {
		return err.status;
	}

	const candidates: unknown[] = [
		err,
		typeof err === 'object' && err !== null ? (err as { cause?: unknown }).cause : undefined
	];

	for (const candidate of candidates) {
		if (
			candidate instanceof Error &&
			!(candidate instanceof AppError) &&
			typeof (candidate as { status?: unknown }).status === 'number' &&
			typeof (candidate as { text?: unknown }).text === 'string'
		) {
			const st = (candidate as unknown as { status: number }).status;
			if (Number.isInteger(st) && st >= 400 && st <= 599) {
				return st;
			}
		}
	}

	return null;
}

function isPrismaUniqueConstraintError(err: unknown): boolean {
	if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
		return true;
	}
	return (
		typeof err === 'object' &&
		err !== null &&
		(err as { name?: unknown }).name === 'PrismaClientKnownRequestError' &&
		(err as { code?: unknown }).code === 'P2002'
	);
}

const FK_RESTRICT_PG_SQLSTATE_REGEX = /\b(23001|23503)\b/;

function isPrismaForeignKeyConstraintError(err: unknown): boolean {
	if (
		err instanceof Prisma.PrismaClientKnownRequestError &&
		(err.code === 'P2003' || err.code === 'P2014')
	) {
		return true;
	}
	if (err && typeof err === 'object') {
		const code = (err as { code?: unknown }).code;
		if (code === 'P2003' || code === 'P2014' || code === '23001' || code === '23503') {
			return true;
		}
		const name = (err as { name?: unknown }).name;
		const message = (err as { message?: unknown }).message;
		if (
			typeof message === 'string' &&
			(name === 'PrismaClientUnknownRequestError' ||
				name === 'PrismaClientKnownRequestError' ||
				err instanceof Prisma.PrismaClientUnknownRequestError) &&
			FK_RESTRICT_PG_SQLSTATE_REGEX.test(message)
		) {
			return true;
		}
	}
	return false;
}

const TRANSIENT_PG_SQLSTATE_REGEX = /\b(40P01|40001|55P03)\b/;

function isPrismaTransientConcurrencyError(err: unknown): boolean {
	if (
		err instanceof Prisma.PrismaClientKnownRequestError &&
		(err.code === 'P2028' || err.code === 'P2034')
	) {
		return true;
	}
	if (err && typeof err === 'object') {
		const code = (err as { code?: unknown }).code;
		if (
			code === 'P2028' ||
			code === 'P2034' ||
			code === '40P01' ||
			code === '40001' ||
			code === '55P03'
		) {
			return true;
		}
		const name = (err as { name?: unknown }).name;
		const message = (err as { message?: unknown }).message;
		if (
			typeof message === 'string' &&
			(name === 'PrismaClientUnknownRequestError' ||
				name === 'PrismaClientKnownRequestError' ||
				err instanceof Prisma.PrismaClientUnknownRequestError) &&
			TRANSIENT_PG_SQLSTATE_REGEX.test(message)
		) {
			return true;
		}
	}
	return false;
}

export function toErrorResponse(err: unknown): Response {
	if (err instanceof AppError) {
		const headers: Record<string, string> = {};
		if (err.code === 'RATE_LIMITED' && typeof err.details?.retryAfterSec === 'number') {
			headers['Retry-After'] = String(Math.max(1, Math.ceil(err.details.retryAfterSec)));
		}
		return json(
			{
				error: {
					code: err.code,
					message: err.message,
					...(err.details ? { details: stripErrorDetailsFields(err.details) } : {})
				}
			},
			{
				status: err.status,
				...(Object.keys(headers).length > 0 ? { headers } : {})
			}
		);
	}

	if (err instanceof ZodError) {
		return json(
			{
				error: {
					code: 'VALIDATION_ERROR' satisfies ErrorCode,
					message: 'Input tidak valid.',
					details: {
						issues: err.issues.map((issue) => ({
							path: issue.path.join('.'),
							message: issue.message
						}))
					}
				}
			},
			{ status: 400 }
		);
	}

	if (err instanceof SyntaxError) {
		return json(
			{
				error: {
					code: 'VALIDATION_ERROR' satisfies ErrorCode,
					message: 'Format JSON tidak valid.'
				}
			},
			{ status: 400 }
		);
	}

	if (isPrismaUniqueConstraintError(err)) {
		return json(
			{
				error: {
					code: 'DUPLICATE_OPERATION' satisfies ErrorCode,
					message: 'Data sudah terdaftar atau sedang diproses.'
				}
			},
			{ status: 409 }
		);
	}

	if (isPrismaForeignKeyConstraintError(err)) {
		return json(
			{
				error: {
					code: 'INVALID_STATUS_TRANSITION' satisfies ErrorCode,
					message:
						'Data tidak dapat dihapus atau diubah karena masih direferensikan oleh catatan terkait.'
				}
			},
			{ status: 409 }
		);
	}

	if (isPrismaTransientConcurrencyError(err)) {
		logger.warn({ err }, 'Transient database concurrency/lock contention error');
		return json(
			{
				error: {
					code: 'INTERNAL_ERROR' satisfies ErrorCode,
					message:
						'Server sedang sibuk memproses transaksi bersamaan. Silakan coba lagi beberapa saat lagi.'
				}
			},
			{
				status: 503,
				headers: {
					'Retry-After': '2'
				}
			}
		);
	}

	const frameworkStatus = extractFrameworkHttpStatus(err);
	if (frameworkStatus !== null && frameworkStatus >= 400 && frameworkStatus < 500) {
		return json(
			{
				error: {
					code: mapHttpStatusToErrorCode(frameworkStatus),
					message: defaultClientHttpErrorMessage(frameworkStatus)
				}
			},
			{ status: frameworkStatus }
		);
	}

	logger.error({ err }, 'Unhandled internal error in API handler');

	return json(
		{
			error: {
				code: 'INTERNAL_ERROR' satisfies ErrorCode,
				message: 'Terjadi kesalahan pada server.'
			}
		},
		{ status: 500 }
	);
}
