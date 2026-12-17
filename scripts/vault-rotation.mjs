import { keyring, seal, unseal } from './vault-crypto.mjs';

/** @typedef {import('@prisma/client').PrismaClient} Client */
/** @param {Client} db @param {ReturnType<typeof keyring>} ring @param {number} size @param {boolean} onlyActive */
async function verify(db, ring, size, onlyActive) {
	let total = 0;
	/** @type {string|undefined} */
	let cursor;
	for (;;) {
		/** @type {import('@prisma/client').AssetSecret[]} */
		const rows = await db.assetSecret.findMany({
			where: { id: { gt: cursor } },
			orderBy: { id: 'asc' },
			take: size
		});
		if (!rows.length) return total;
		for (const row of rows) {
			if (onlyActive && row.keyVersion !== ring.active) throw new Error('Rotasi belum lengkap.');
			unseal(ring, row).fill(0);
			total++;
			cursor = row.id;
		}
	}
}

/** Berjalan offline, saat semua penulis berhenti. Setiap batch punya transaksi dan audit sendiri.
 * @param {Client} db
 * @param {Record<string,string|undefined>} env
 * @param {{size?:number,maxBatches?:number,verifyOnly?:boolean}} options */
export async function rotateVault(
	db,
	env,
	{ size = 50, maxBatches = Infinity, verifyOnly = false } = {}
) {
	if (!Number.isInteger(size) || size < 1 || size > 500)
		throw new Error('Ukuran batch tidak valid.');
	const ring = keyring(env);
	const total = await verify(db, ring, size, verifyOnly);
	if (verifyOnly) return { total, rotated: 0, complete: true };
	let rotated = 0;
	for (let i = 0; i < maxBatches; i++) {
		const count = await db.$transaction(
			async (tx) => {
				const rows = await tx.assetSecret.findMany({
					where: { keyVersion: { not: ring.active } },
					orderBy: { id: 'asc' },
					take: size
				});
				if (!rows.length) return 0;
				for (const assetId of [...new Set(rows.map((r) => r.assetId))].sort()) {
					await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('asset_secret'), hashtext(${assetId}))`;
				}
				for (const row of rows) {
					const bytes = unseal(ring, row);
					try {
						const keyVersion = ring.active;
						const encrypted = seal(ring, { ...row, keyVersion }, bytes);
						await tx.assetSecret.update({
							where: { id: row.id, revision: row.revision, keyVersion: row.keyVersion },
							data: { ...encrypted, keyVersion, updatedAt: row.updatedAt }
						});
					} finally {
						bytes.fill(0);
					}
				}
				await tx.auditLog.create({
					data: {
						entityType: 'AssetSecret',
						entityId: 'rotation',
						action: 'ASSET_SECRET_ROTATED',
						after: { count: rows.length }
					}
				});
				return rows.length;
			},
			{ timeout: 30000 }
		);
		if (!count) break;
		rotated += count;
	}
	if (await db.assetSecret.count({ where: { keyVersion: { not: ring.active } } }))
		return { total, rotated, complete: false };
	if ((await verify(db, ring, size, true)) !== total) throw new Error('Jumlah data berubah.');
	return { total, rotated, complete: true };
}
