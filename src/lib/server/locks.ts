import type { DbTx } from '$lib/server/audit';

export type GlobalGuardName = 'user_last_admin_guard' | 'asset_code_seq';

type LockNamespace = 'sync_op' | 'guard' | 'user' | 'shift_user' | 'loan' | 'evidence';

/**
 * Hierarki urutan pengambilan PostgreSQL Transaction-Level Advisory Lock (L0 -> L5):
 *   L0: sync_op     (lockSyncOp)
 *   L1: guard       (lockGlobalGuard)
 *   L2: user        (lockUsers — selalu diurutkan userId ASC)
 *   L3: shift_user  (lockShiftForUser) / loan (lockLoan)
 *   L4: evidence    (lockEvidences — selalu diurutkan evidenceId ASC)
 *   L5: row lock Asset melalui updateMany berurutan assetId ASC
 *
 * Menggunakan overload 2-argumen pg_advisory_xact_lock(int4, int4) agar ruang kunci
 * tiap namespace terisolasi penuh dan bebas tabrakan hash antar-domain.
 */
async function acquireAdvisoryXactLock(
	tx: DbTx,
	namespace: LockNamespace,
	key: string
): Promise<void> {
	await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${namespace}), hashtext(${key}))`;
}

function uniqueSortedKeys(keys: Iterable<string>): string[] {
	const set = new Set<string>();
	for (const raw of keys) {
		const trimmed = raw.trim();
		if (trimmed.length > 0) {
			set.add(trimmed);
		}
	}
	return Array.from(set).sort((a, b) => a.localeCompare(b));
}

/** L0: Kunci operasi sinkronisasi per clientOpId (paling luar). */
export async function lockSyncOp(tx: DbTx, clientOpId: string): Promise<void> {
	await acquireAdvisoryXactLock(tx, 'sync_op', clientOpId.trim());
}

/** L1: Kunci penjaga global (mis. batas minimal 1 Admin aktif atau pembangkitan kode AST-XXXX). */
export async function lockGlobalGuard(tx: DbTx, guardName: GlobalGuardName): Promise<void> {
	await acquireAdvisoryXactLock(tx, 'guard', guardName);
}

/** L2: Kunci satu atau beberapa User dalam urutan kanonis userId ASC. */
export async function lockUsers(tx: DbTx, userIds: Iterable<string>): Promise<void> {
	for (const id of uniqueSortedKeys(userIds)) {
		await acquireAdvisoryXactLock(tx, 'user', id);
	}
}

/** L3a: Kunci pembukaan shift per petugas. */
export async function lockShiftForUser(tx: DbTx, userId: string): Promise<void> {
	await acquireAdvisoryXactLock(tx, 'shift_user', userId.trim());
}

/** L3b: Kunci mutasi siklus hidup satu Loan (handover, return, approve, reject, declared LOST). */
export async function lockLoan(tx: DbTx, loanId: string): Promise<void> {
	await acquireAdvisoryXactLock(tx, 'loan', loanId.trim());
}

/** L4: Kunci satu atau beberapa foto bukti (Evidence) dalam urutan kanonis evidenceId ASC. */
export async function lockEvidences(tx: DbTx, evidenceIds: Iterable<string>): Promise<void> {
	for (const id of uniqueSortedKeys(evidenceIds)) {
		await acquireAdvisoryXactLock(tx, 'evidence', id);
	}
}
