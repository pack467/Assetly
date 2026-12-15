import { AppError } from '$lib/shared/errors';

interface RateLimitBucket {
	attempts: number;
	resetAt: number;
}

export const MAX_PAIR_ATTEMPTS = 5;
export const MAX_IP_ATTEMPTS = 20;
export const MAX_ACCOUNT_DISTRIBUTED_ATTEMPTS = 30;
export const WINDOW_MS = 15 * 60 * 1000; // 15 menit
export const ACCOUNT_DISTRIBUTED_COOLDOWN_MS = 60 * 1000; // rem darurat 60 detik terhadap distributed brute-force
export const MAX_RATE_LIMIT_BUCKETS = 10_000;
export const MIN_SWEEP_INTERVAL_MS = 60 * 1000; // sweep penuh maksimal 1 kali per menit
const SWEEP_THRESHOLD = 200;

const buckets = new Map<string, RateLimitBucket>();
let lastSweepAtMs: number | null = null;

export function sweepExpiredRateLimitBuckets(now = Date.now()): number {
	lastSweepAtMs = now;
	let removed = 0;
	for (const [key, entry] of buckets.entries()) {
		if (now >= entry.resetAt) {
			buckets.delete(key);
			removed++;
		}
	}
	return removed;
}

function maybeSweepAndEvictIfNeeded(now: number): void {
	if (buckets.size >= SWEEP_THRESHOLD) {
		const canSweep =
			lastSweepAtMs === null || Math.abs(now - lastSweepAtMs) >= MIN_SWEEP_INTERVAL_MS;
		if (canSweep) {
			sweepExpiredRateLimitBuckets(now);
		}
	}

	while (buckets.size >= MAX_RATE_LIMIT_BUCKETS) {
		const oldestKey = buckets.keys().next().value;
		if (oldestKey === undefined) break;
		buckets.delete(oldestKey);
	}
}

export function getRateLimitBucketCount(): number {
	return buckets.size;
}

function assertBucketBelowMax(key: string, maxAttempts: number, now: number): void {
	const entry = buckets.get(key);
	if (!entry) return;

	if (now >= entry.resetAt) {
		buckets.delete(key);
		return;
	}

	if (entry.attempts >= maxAttempts) {
		const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
		throw new AppError(
			'RATE_LIMITED',
			'Terlalu banyak percobaan login. Silakan coba lagi beberapa saat lagi.',
			{ retryAfterSec }
		);
	}
}

function incrementBucket(key: string, windowMs: number, now: number): number {
	const existing = buckets.get(key);
	if (existing && now < existing.resetAt) {
		existing.attempts += 1;
		return existing.attempts;
	}

	maybeSweepAndEvictIfNeeded(now);
	buckets.set(key, {
		attempts: 1,
		resetAt: now + windowMs
	});
	return 1;
}

export function assertLoginRateLimit(key: string, now = Date.now()): void {
	assertBucketBelowMax(key, MAX_PAIR_ATTEMPTS, now);
}

export function recordFailedLoginAttempt(key: string, now = Date.now()): void {
	incrementBucket(key, WINDOW_MS, now);
}

export function assertLoginAllowed(params: { email: string; ip?: string }, now = Date.now()): void {
	const normalizedEmail = params.email.trim().toLowerCase();
	const normalizedIp = (params.ip?.trim() || 'unknown').toLowerCase();

	// 1. Kuota gagal per-IP lintas seluruh email (mencegah credential stuffing dari satu IP)
	if (normalizedIp !== 'unknown') {
		assertBucketBelowMax(`ip:${normalizedIp}`, MAX_IP_ATTEMPTS, now);
	}

	// 2. Kuota gagal per pasangan email+IP (mencegah penyerang dari IP lain mengunci akun Admin di IP kantor)
	assertBucketBelowMax(`${normalizedEmail}:${normalizedIp}`, MAX_PAIR_ATTEMPTS, now);

	// 3. Rem darurat singkat (60 detik) terhadap serangan brute-force terdistribusi multi-IP pada satu akun
	assertBucketBelowMax(`acct_cool:${normalizedEmail}`, 1, now);
}

export function recordLoginFailure(params: { email: string; ip?: string }, now = Date.now()): void {
	const normalizedEmail = params.email.trim().toLowerCase();
	const normalizedIp = (params.ip?.trim() || 'unknown').toLowerCase();

	incrementBucket(`${normalizedEmail}:${normalizedIp}`, WINDOW_MS, now);

	if (normalizedIp !== 'unknown') {
		incrementBucket(`ip:${normalizedIp}`, WINDOW_MS, now);
	}

	const acctAttempts = incrementBucket(`acct:${normalizedEmail}`, WINDOW_MS, now);
	if (acctAttempts >= MAX_ACCOUNT_DISTRIBUTED_ATTEMPTS) {
		buckets.delete(`acct:${normalizedEmail}`);
		maybeSweepAndEvictIfNeeded(now);
		buckets.set(`acct_cool:${normalizedEmail}`, {
			attempts: 1,
			resetAt: now + ACCOUNT_DISTRIBUTED_COOLDOWN_MS
		});
	}
}

function decrementOrDeleteBucket(key: string): void {
	const existing = buckets.get(key);
	if (!existing) return;
	if (existing.attempts <= 1) {
		buckets.delete(key);
	} else {
		existing.attempts -= 1;
	}
}

export function clearPairLoginFailures(params: { email: string; ip?: string }): void {
	const normalizedEmail = params.email.trim().toLowerCase();
	const normalizedIp = (params.ip?.trim() || 'unknown').toLowerCase();
	buckets.delete(`${normalizedEmail}:${normalizedIp}`);
	if (normalizedIp !== 'unknown') {
		decrementOrDeleteBucket(`ip:${normalizedIp}`);
	}
	decrementOrDeleteBucket(`acct:${normalizedEmail}`);
}

export function clearLoginRateLimit(key: string): void {
	buckets.delete(key);
	const sepIdx = key.indexOf(':');
	if (
		sepIdx > 0 &&
		!key.startsWith('ip:') &&
		!key.startsWith('acct:') &&
		!key.startsWith('acct_cool:')
	) {
		const emailPart = key.slice(0, sepIdx).trim().toLowerCase();
		const ipPart = key
			.slice(sepIdx + 1)
			.trim()
			.toLowerCase();
		if (ipPart) buckets.delete(`ip:${ipPart}`);
		if (emailPart) {
			buckets.delete(`acct:${emailPart}`);
			buckets.delete(`acct_cool:${emailPart}`);
		}
	}
}
