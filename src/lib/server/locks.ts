import type { DbTx } from '$lib/server/audit';

export type GlobalGuardName =
	'user_last_admin_guard' | 'asset_code_seq' | 'ticket_code_seq' | 'job_runner_guard';

type LockNamespace =
	| 'sync_op'
	| 'guard'
	| 'user'
	| 'shift_user'
	| 'loan'
	| 'ticket'
	| 'master'
	| 'consumable'
	| 'subnet'
	| 'asset_secret'
	| 'custody'
	| 'account'
	| 'license'
	| 'evidence';
type TrackedNamespace = LockNamespace | 'asset_row';

const LOCK_LEVEL_BY_NAMESPACE: Record<TrackedNamespace, number> = {
	sync_op: 0,
	guard: 1,
	user: 2,
	shift_user: 3,
	loan: 3,
	ticket: 3,
	master: 3,
	consumable: 3,
	subnet: 3,
	asset_secret: 3,
	custody: 3,
	account: 3,
	license: 3,
	evidence: 4,
	asset_row: 5
};

const NAMESPACE_TIEBREAKER: Record<TrackedNamespace, number> = {
	sync_op: 0,
	guard: 1,
	user: 2,
	shift_user: 30,
	loan: 31,
	ticket: 32,
	master: 33,
	consumable: 34,
	subnet: 35,
	asset_secret: 36,
	custody: 37,
	account: 38,
	license: 39,
	evidence: 40,
	asset_row: 50
};

interface TxLockTrackerState {
	maxLevel: number;
	lastTiebreaker: number;
	lastNamespace: TrackedNamespace;
	lastKey: string;
	heldLocks: Set<string>;
}

const txLockTracker = new WeakMap<object, TxLockTrackerState>();

function compareCanonicalAsc(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function assertLockOrderInTest(tx: DbTx, namespace: TrackedNamespace, key: string): void {
	if (process.env.NODE_ENV !== 'test') return;

	const lockId = `${namespace}:${key}`;
	const level = LOCK_LEVEL_BY_NAMESPACE[namespace];
	const tiebreaker = NAMESPACE_TIEBREAKER[namespace];
	const prev = txLockTracker.get(tx as unknown as object);

	if (prev) {
		if (prev.heldLocks.has(lockId)) {
			return;
		}
		if (level < prev.maxLevel) {
			throw new Error(
				`Pelanggaran urutan lock L0->L5: mencoba mengambil L${level} (${namespace}:${key}) setelah L${prev.maxLevel} (${prev.lastNamespace}:${prev.lastKey}).`
			);
		}
		if (level === prev.maxLevel) {
			if (tiebreaker < prev.lastTiebreaker) {
				throw new Error(
					`Pelanggaran urutan namespace lock pada L${level}: mencoba mengambil ${namespace}:${key} setelah ${prev.lastNamespace}:${prev.lastKey}.`
				);
			}
			if (namespace === prev.lastNamespace && compareCanonicalAsc(key, prev.lastKey) < 0) {
				throw new Error(
					`Pelanggaran urutan kunci ASC pada L${level} (${namespace}): mencoba mengambil "${key}" setelah "${prev.lastKey}".`
				);
			}
		}
		prev.maxLevel = level;
		prev.lastTiebreaker = tiebreaker;
		prev.lastNamespace = namespace;
		prev.lastKey = key;
		prev.heldLocks.add(lockId);
		return;
	}

	txLockTracker.set(tx as unknown as object, {
		maxLevel: level,
		lastTiebreaker: tiebreaker,
		lastNamespace: namespace,
		lastKey: key,
		heldLocks: new Set([lockId])
	});
}

/**
 * Guard khusus NODE_ENV=test untuk memverifikasi penguncian baris Asset (L5) selalu diambil
 * setelah L0..L4 dan berurutan assetId ASC. Tidak menjalankan query apapun di produksi.
 */
export function trackAssetRowLockInTest(tx: DbTx, assetId: string): void {
	assertLockOrderInTest(tx, 'asset_row', assetId.trim());
}

/**
 * Hierarki urutan pengambilan PostgreSQL Transaction-Level Advisory Lock (L0 -> L5):
 *   L0: sync_op     (lockSyncOp)
 *   L1: guard       (lockGlobalGuard)
 *   L2: user        (lockUsers — selalu diurutkan userId ASC)
 *   L3: shift_user (30) -> loan (31) -> ticket (32) -> master (33) -> consumable (34) -> subnet (35) -> asset_secret (36) -> custody (37) -> account (38) -> license (39)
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
	assertLockOrderInTest(tx, namespace, key);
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
	return Array.from(set).sort(compareCanonicalAsc);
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

/** L3c: Kunci mutasi siklus hidup satu tiket (MaintenanceTicket / SupportTicket) sebelum menyentuh Evidence (L4) atau Asset (L5). */
export async function lockTicket(tx: DbTx, ticketId: string): Promise<void> {
	await acquireAdvisoryXactLock(tx, 'ticket', ticketId.trim());
}

export async function lockConsumables(tx: DbTx, itemIds: Iterable<string>) {
	for (const id of uniqueSortedKeys(itemIds)) await acquireAdvisoryXactLock(tx, 'consumable', id);
}
export async function lockSubnets(tx: DbTx, subnetIds: Iterable<string>) {
	for (const id of uniqueSortedKeys(subnetIds)) await acquireAdvisoryXactLock(tx, 'subnet', id);
}
export async function lockMasters(tx: DbTx, keys: Iterable<string>) {
	for (const key of uniqueSortedKeys(keys)) await acquireAdvisoryXactLock(tx, 'master', key);
}

export async function lockAssetSecret(tx: DbTx, assetId: string) {
	await acquireAdvisoryXactLock(tx, 'asset_secret', assetId.trim());
}

/** L3: Kunci mutasi custody alokasi tetap per assetId dalam urutan kanonis ASC (tiebreaker 37). */
export async function lockCustodies(tx: DbTx, assetIds: Iterable<string>): Promise<void> {
	for (const id of uniqueSortedKeys(assetIds)) {
		await acquireAdvisoryXactLock(tx, 'custody', id);
	}
}

/** L3: Kunci mutasi akses akun karyawan per kunci sistem+identitas ternormalisasi ASC (tiebreaker 38). */
export async function lockAccountKeys(tx: DbTx, accountKeys: Iterable<string>): Promise<void> {
	for (const key of uniqueSortedKeys(accountKeys)) {
		await acquireAdvisoryXactLock(tx, 'account', key);
	}
}

/** L3: Kunci mutasi kontrak lisensi & seat per contractId ASC (tiebreaker 39). */
export async function lockContracts(tx: DbTx, contractIds: Iterable<string>): Promise<void> {
	for (const id of uniqueSortedKeys(contractIds)) {
		await acquireAdvisoryXactLock(tx, 'license', id);
	}
}

/** L4: Kunci satu atau beberapa foto bukti (Evidence) dalam urutan kanonis evidenceId ASC. */
export async function lockEvidences(tx: DbTx, evidenceIds: Iterable<string>): Promise<void> {
	for (const id of uniqueSortedKeys(evidenceIds)) {
		await acquireAdvisoryXactLock(tx, 'evidence', id);
	}
}
