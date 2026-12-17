import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const invalid = () => new Error('Konfigurasi atau data brankas tidak valid.');

/** @param {string|undefined} encoded */
function decodeKey(encoded) {
	if (!encoded || encoded.length !== 44) throw invalid();
	const key = Buffer.from(encoded, 'base64');
	if (key.length !== 32 || key.toString('base64') !== encoded) throw invalid();
	return key;
}

/** @param {Record<string,string|undefined>} env */
export function keyring(env) {
	const version = env.ASSET_VAULT_KEY_VERSION ?? '1';
	if (!/^[1-9]\d{0,9}$/.test(version) || Number(version) > 2147483647) throw invalid();
	const active = Number(version);
	const keys = new Map([[active, decodeKey(env.ASSET_VAULT_MASTER_KEY)]]);
	for (const name of Object.keys(env)) {
		const match = /^ASSET_VAULT_KEY_V([1-9]\d*)$/.exec(name);
		if (!match) continue;
		const v = Number(match[1]);
		const key = decodeKey(env[name]);
		if (v >= active || [...keys.values()].some((k) => key.equals(k))) throw invalid();
		keys.set(v, key);
	}
	return { active, keys };
}

/** @typedef {{assetId:string,kind:string,keyVersion:number,revision:number}} Identity */
/** @param {Identity} row */
function aad(row) {
	return Buffer.from(JSON.stringify([row.assetId, row.kind, row.keyVersion, row.revision]), 'utf8');
}

/** @param {ReturnType<typeof keyring>} ring @param {Identity} row @param {Uint8Array} bytes */
export function seal(ring, row, bytes) {
	const iv = randomBytes(12);
	const key = ring.keys.get(row.keyVersion);
	if (!key || row.keyVersion !== ring.active) throw invalid();
	const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
	cipher.setAAD(aad(row));
	const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
	return { ciphertext, iv, authTag: cipher.getAuthTag() };
}

/** @param {ReturnType<typeof keyring>} ring @param {Identity & {iv:Uint8Array,authTag:Uint8Array,ciphertext:Uint8Array}} row */
export function unseal(ring, row) {
	const key = ring.keys.get(row.keyVersion);
	if (!key || row.iv.length !== 12 || row.authTag.length !== 16 || !row.ciphertext.length)
		throw invalid();
	const decipher = createDecipheriv('aes-256-gcm', key, row.iv, { authTagLength: 16 });
	decipher.setAAD(aad(row));
	decipher.setAuthTag(row.authTag);
	const pending = decipher.update(row.ciphertext);
	try {
		return Buffer.concat([pending, decipher.final()]);
	} finally {
		pending.fill(0);
	}
}
