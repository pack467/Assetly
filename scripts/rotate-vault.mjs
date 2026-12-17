import { PrismaClient } from '@prisma/client';
import { rotateVault } from './vault-rotation.mjs';
const db = new PrismaClient({ log: [] });
try {
	const mode = process.argv[2];
	if (!['--rotate', '--verify'].includes(mode)) throw new Error();
	const result = await rotateVault(db, process.env, { verifyOnly: mode === '--verify' });
	if (!result.complete) throw new Error();
	console.log('Terverifikasi %d baris, dirotasi %d.', result.total, result.rotated);
} catch {
	console.error('Verifikasi/rotasi gagal. Periksa mode, versi, kunci dan integritas cadangan.');
	process.exitCode = 1;
} finally {
	await db.$disconnect();
}
