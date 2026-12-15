import { AppError } from '$lib/shared/errors';

interface BucketEntry {
	count: number;
	resetAt: number;
}

export const QUICK_REPORT_GET_MAX_PER_IP = 30;
export const QUICK_REPORT_GET_WINDOW_MS = 5 * 60 * 1000; // 5 menit

export const QUICK_REPORT_POST_MAX_PER_IP_TOKEN = 5;
export const QUICK_REPORT_POST_MAX_PER_IP = 10;
export const QUICK_REPORT_POST_WINDOW_MS = 10 * 60 * 1000; // 10 menit

const MAX_PUBLIC_BUCKETS = 10_000;
const SWEEP_THRESHOLD = 250;
const MIN_SWEEP_INTERVAL_MS = 60_000;

const publicBuckets = new Map<string, BucketEntry>();
let lastSweepAtMs: number | null = null;

function sweepIfNeeded(now: number): void {
	if (publicBuckets.size >= SWEEP_THRESHOLD) {
		if (lastSweepAtMs === null || Math.abs(now - lastSweepAtMs) >= MIN_SWEEP_INTERVAL_MS) {
			lastSweepAtMs = now;
			for (const [k, v] of publicBuckets.entries()) {
				if (now >= v.resetAt) {
					publicBuckets.delete(k);
				}
			}
		}
	}

	while (publicBuckets.size >= MAX_PUBLIC_BUCKETS) {
		const oldest = publicBuckets.keys().next().value;
		if (oldest === undefined) break;
		publicBuckets.delete(oldest);
	}
}

function checkBucketBelowLimit(
	key: string,
	maxRequests: number,
	message: string,
	now: number
): void {
	const existing = publicBuckets.get(key);
	if (!existing) return;

	if (now >= existing.resetAt) {
		publicBuckets.delete(key);
		return;
	}

	if (existing.count >= maxRequests) {
		const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
		throw new AppError('RATE_LIMITED', message, { retryAfterSec });
	}
}

function incrementPublicBucket(key: string, windowMs: number, now: number): void {
	const existing = publicBuckets.get(key);
	if (existing && now < existing.resetAt) {
		existing.count += 1;
		return;
	}
	sweepIfNeeded(now);
	publicBuckets.set(key, {
		count: 1,
		resetAt: now + windowMs
	});
}

export function assertAndConsumeQuickReportGetRateLimit(ip?: string, now = Date.now()): void {
	const normalizedIp = (ip?.trim() || 'unknown').toLowerCase();
	const ipKey = `qr_get_ip:${normalizedIp}`;

	checkBucketBelowLimit(
		ipKey,
		QUICK_REPORT_GET_MAX_PER_IP,
		'Terlalu banyak permintaan halaman lapor cepat dari alamat IP ini. Silakan tunggu beberapa saat.',
		now
	);
	incrementPublicBucket(ipKey, QUICK_REPORT_GET_WINDOW_MS, now);
}

export function assertAndConsumeQuickReportPostRateLimit(
	ip: string | undefined,
	token: string,
	now = Date.now()
): void {
	const normalizedIp = (ip?.trim() || 'unknown').toLowerCase();
	const normalizedToken = token.trim().slice(0, 80);

	const pairKey = `qr_post_pair:${normalizedIp}:${normalizedToken}`;
	const ipKey = `qr_post_ip:${normalizedIp}`;

	checkBucketBelowLimit(
		pairKey,
		QUICK_REPORT_POST_MAX_PER_IP_TOKEN,
		'Terlalu banyak pengiriman laporan cepat pada kode QR ini. Silakan coba kembali beberapa menit lagi.',
		now
	);
	checkBucketBelowLimit(
		ipKey,
		QUICK_REPORT_POST_MAX_PER_IP,
		'Terlalu banyak pengiriman laporan cepat dari alamat IP ini. Silakan coba kembali beberapa menit lagi.',
		now
	);

	incrementPublicBucket(pairKey, QUICK_REPORT_POST_WINDOW_MS, now);
	incrementPublicBucket(ipKey, QUICK_REPORT_POST_WINDOW_MS, now);
}

export function resetPublicRateLimitForTest(): void {
	publicBuckets.clear();
	lastSweepAtMs = null;
}
