import { hash, verify } from '@node-rs/argon2';

const ARGON2_OPTIONS = {
	memoryCost: 19456,
	timeCost: 2,
	outputLen: 32,
	parallelism: 1
};

let dummyHashPromise: Promise<string> | null = null;

export async function hashPassword(plainPassword: string): Promise<string> {
	return hash(plainPassword, ARGON2_OPTIONS);
}

export async function verifyPassword(
	passwordHash: string,
	plainPassword: string
): Promise<boolean> {
	try {
		return await verify(passwordHash, plainPassword);
	} catch {
		return false;
	}
}

/**
 * Menjalankan verifikasi Argon2 dummy dengan parameter biaya identik saat akun tidak ditemukan / nonaktif
 * agar waktu respons login tidak membocorkan keberadaan email terdaftar (R-07).
 */
export async function verifyDummyPassword(plainPassword: string): Promise<void> {
	if (!dummyHashPromise) {
		dummyHashPromise = hash('__itam_dummy_anti_enumeration_timing_guard__', ARGON2_OPTIONS);
	}
	const dummyHash = await dummyHashPromise;
	await verifyPassword(dummyHash, plainPassword);
}
