import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';

describe('Milestone M6: Pengerasan Dual-Build, Backup + Restore Terverifikasi, & Kesiapan Pilot', () => {
	describe('1. Kepatuhan Dual-Build Produksi (adapter-node & adapter-static Capacitor) dan Isolasi Artefak', () => {
		it('memastikan konfigurasi prerender=false eksplisit pada /m, /lapor, dan /admin, redirect otomatis Capacitor ke /m, artefak build & build-mobile valid, serta proteksi .gitignore/.dockerignore terhadap dump & cluster lokal', () => {
			const root = process.cwd();

			// 1. Konfigurasi eksplisit prerender = false agar rute dinamis /lapor/[token] & /admin/* tidak dipaksa prerender statis pada target APK
			const mLayoutTs = path.join(root, 'src/routes/m/+layout.ts');
			const laporLayoutTs = path.join(root, 'src/routes/lapor/+layout.ts');
			const adminLayoutTs = path.join(root, 'src/routes/admin/+layout.ts');

			expect(fs.existsSync(mLayoutTs)).toBe(true);
			expect(fs.existsSync(laporLayoutTs)).toBe(true);
			expect(fs.existsSync(adminLayoutTs)).toBe(true);

			expect(fs.readFileSync(mLayoutTs, 'utf8')).toContain('ssr = false');
			expect(fs.readFileSync(mLayoutTs, 'utf8')).toContain('prerender = false');
			expect(fs.readFileSync(laporLayoutTs, 'utf8')).toContain('prerender = false');
			expect(fs.readFileSync(adminLayoutTs, 'utf8')).toContain('prerender = false');

			// 2. Halaman root (/) mengarahkan otomatis ke /m bila berjalan di dalam APK native Capacitor
			const rootPageContent = fs.readFileSync(path.join(root, 'src/routes/+page.svelte'), 'utf8');
			expect(rootPageContent).toContain('Capacitor.isNativePlatform()');
			expect(rootPageContent).toContain("goto('/m'");

			// 3. Verifikasi hasil dual-build produksi (build/ untuk server Node dan build-mobile/ untuk SPA Capacitor)
			expect(fs.existsSync(path.join(root, 'build/index.js'))).toBe(true);
			expect(fs.existsSync(path.join(root, 'build/handler.js'))).toBe(true);
			expect(fs.existsSync(path.join(root, 'build-mobile/index.html'))).toBe(true);
			expect(fs.existsSync(path.join(root, 'build-mobile/brand/itam-wordmark.svg'))).toBe(true);
			expect(fs.existsSync(path.join(root, 'build-mobile/icon-192.png'))).toBe(true);
			// Tidak boleh ada halaman HTML statis hasil prerender paksa untuk /lapor atau /admin di build-mobile
			expect(fs.existsSync(path.join(root, 'build-mobile/lapor'))).toBe(false);
			expect(fs.existsSync(path.join(root, 'build-mobile/admin'))).toBe(false);

			// 4. Proteksi .gitignore dan .dockerignore agar backup dump, storage foto, & cluster PG lokal tidak bocor ke Git/Image
			const gitignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');
			const dockerignore = fs.readFileSync(path.join(root, '.dockerignore'), 'utf8');

			for (const pattern of ['build-mobile', '*.dump', 'backups']) {
				expect(gitignore).toContain(pattern);
				expect(dockerignore).toContain(pattern);
			}
			expect(dockerignore).toContain('.pgdata-*');
			expect(dockerignore).toContain('.storage');
			expect(dockerignore).toContain('.env');
		});
	});
});
