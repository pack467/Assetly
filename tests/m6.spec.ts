import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import { describe, it, expect } from 'vitest';
import { prisma } from '../src/lib/server/db';
import { hashPassword } from '../src/lib/server/auth/password';
import {
	createItamBackup,
	dropDatabaseForVerification,
	restoreItamBackup,
	verifyItamBackupBundle
} from '../scripts/backup-restore.mjs';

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

	describe('2. Skrip Otomatis Backup + Verifikasi Checksum SHA-256 + Restore ke Database Uji Terpisah (Bagian 15, 16, & 19 M6)', () => {
		it('membuat bundle backup (pg_dump + evidence.tar.gz + SHA256SUMS), menolak restore bila berkas dimanipulasi (checksum mismatch), serta me-restore utuh data, foto, unique index, dan trigger AuditLog append-only ke database uji terpisah', async () => {
			await prisma.$connect();
			const suffix = randomUUID().slice(0, 8);
			const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `itam-m6-backup-${suffix}-`));
			const srcEvidenceDir = path.join(tempRoot, 'src-evidence');
			const backupBundleDir = path.join(tempRoot, 'bundle');
			const tamperedBundleDir = path.join(tempRoot, 'bundle-tampered');
			const restoredEvidenceDir = path.join(tempRoot, 'restored-evidence');

			const sourceDbUrl =
				process.env.DATABASE_URL ||
				'postgresql://postgres:postgres@127.0.0.1:5433/itam_dev?schema=public';
			const parsedUrl = new URL(sourceDbUrl);
			const restoreDbName = `itam_m6_restore_${suffix.replace(/-/g, '')}`;
			parsedUrl.pathname = `/${restoreDbName}`;
			const targetDbUrl = parsedUrl.toString();

			let restoredPrisma: PrismaClient | null = null;

			try {
				// 1. Siapkan data sumber + berkas foto JPEG fisik di srcEvidenceDir
				const relImageKey = `checkout/2026-12-17/m6-evidence-${suffix}.jpg`;
				const srcPhotoPath = path.join(srcEvidenceDir, relImageKey);
				fs.mkdirSync(path.dirname(srcPhotoPath), { recursive: true });
				const jpegBytes = Buffer.concat([
					Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]),
					Buffer.from(`ITAM-M6-BACKUP-RESTORE-PAYLOAD-${suffix}`, 'utf8'),
					Buffer.from([0xff, 0xd9])
				]);
				fs.writeFileSync(srcPhotoPath, jpegBytes);
				const expectedPhotoSha256 = createHash('sha256').update(jpegBytes).digest('hex');

				const pwdHash = await hashPassword('M6Restore!2026');
				const user = await prisma.user.create({
					data: {
						name: `Petugas M6 Backup ${suffix}`,
						email: `m6-backup-${suffix}@itam.local`,
						passwordHash: pwdHash,
						role: 'OFFICER',
						isActive: true
					}
				});
				const category = await prisma.category.create({
					data: {
						name: `Kategori M6 ${suffix}`,
						requiresApproval: false
					}
				});
				const location = await prisma.location.create({
					data: {
						name: `Lokasi M6 ${suffix}`,
						latitude: -6.2,
						longitude: 106.816,
						radiusM: 100,
						isActive: true
					}
				});
				const asset = await prisma.asset.create({
					data: {
						code: `AST-M6-${suffix.toUpperCase()}`,
						qrToken: `qr_m6_${randomUUID()}`,
						name: `Laptop Uji Restore M6 ${suffix}`,
						categoryId: category.id,
						homeLocationId: location.id,
						status: 'BORROWED'
					}
				});
				const evidence = await prisma.evidence.create({
					data: {
						purpose: 'CHECKOUT',
						imageKey: relImageKey,
						userId: user.id,
						takenAtDevice: new Date(),
						receivedAtServer: new Date(),
						gpsAvailable: true,
						latitude: -6.2,
						longitude: 106.816,
						accuracyM: 8,
						isMockLocation: false,
						locationId: location.id,
						riskLevel: 'NORMAL'
					}
				});
				const loan = await prisma.loan.create({
					data: {
						borrowerId: user.id,
						createdById: user.id,
						purpose: 'Uji Integrasi Backup & Restore M6',
						expectedReturnAt: new Date(Date.now() + 86400_000),
						status: 'ACTIVE',
						items: {
							create: {
								assetId: asset.id,
								checkoutEvidenceId: evidence.id
							}
						}
					},
					include: { items: true }
				});
				const auditEntry = await prisma.auditLog.create({
					data: {
						actorId: user.id,
						action: 'M6_BACKUP_SENTINEL_CREATED',
						entityType: 'Loan',
						entityId: loan.id,
						after: { assetCode: asset.code, suffix }
					}
				});

				// 2. Jalankan pembuatan backup lengkap (PostgreSQL custom dump + arsip .storage/evidence + checksum SHA-256)
				const backupRes = await createItamBackup({
					dbUrl: sourceDbUrl,
					evidenceDir: srcEvidenceDir,
					outDir: backupBundleDir
				});

				expect(fs.existsSync(path.join(backupBundleDir, 'db.dump'))).toBe(true);
				expect(fs.existsSync(path.join(backupBundleDir, 'evidence.tar.gz'))).toBe(true);
				expect(fs.existsSync(path.join(backupBundleDir, 'manifest.json'))).toBe(true);
				expect(fs.existsSync(path.join(backupBundleDir, 'SHA256SUMS'))).toBe(true);
				expect(backupRes.manifest.evidence.fileCount).toBe(1);

				const verifyOk = await verifyItamBackupBundle(backupBundleDir);
				expect(verifyOk.ok).toBe(true);

				// 3. Uji deteksi korupsi/manipulasi berkas: ubah 1 byte pada salinan db.dump -> restore wajib GAGAL checksum sebelum menyentuh target
				fs.cpSync(backupBundleDir, tamperedBundleDir, { recursive: true });
				const tamperedDumpPath = path.join(tamperedBundleDir, 'db.dump');
				const dumpBuf = fs.readFileSync(tamperedDumpPath);
				dumpBuf[dumpBuf.length - 1] = dumpBuf[dumpBuf.length - 1] ^ 0xff;
				fs.writeFileSync(tamperedDumpPath, dumpBuf);

				await expect(
					restoreItamBackup({
						bundleDir: tamperedBundleDir,
						targetDbUrl,
						targetEvidenceDir: restoredEvidenceDir,
						createTargetDb: true,
						confirmOverwrite: true
					})
				).rejects.toThrow(/checksum|sha256/i);

				// 4. Jalankan restore bundle yang valid ke database uji TERPISAH + folder evidence terpisah
				await restoreItamBackup({
					bundleDir: backupBundleDir,
					targetDbUrl,
					targetEvidenceDir: restoredEvidenceDir,
					createTargetDb: true,
					confirmOverwrite: true
				});

				// 5. Verifikasi berkas fisik foto bukti ter-restore identik byte-per-byte
				const restoredPhotoPath = path.join(restoredEvidenceDir, relImageKey);
				expect(fs.existsSync(restoredPhotoPath)).toBe(true);
				const restoredPhotoSha256 = createHash('sha256')
					.update(fs.readFileSync(restoredPhotoPath))
					.digest('hex');
				expect(restoredPhotoSha256).toBe(expectedPhotoSha256);

				// 6. Koneksi PrismaClient terpisah ke database hasil restore untuk memverifikasi keutuhan data, indeks, dan trigger
				restoredPrisma = new PrismaClient({
					datasources: { db: { url: targetDbUrl } }
				});
				await restoredPrisma.$connect();

				const [restoredAsset, restoredLoan, restoredAudit] = await Promise.all([
					restoredPrisma.asset.findUnique({ where: { id: asset.id } }),
					restoredPrisma.loan.findUnique({
						where: { id: loan.id },
						include: { items: true }
					}),
					restoredPrisma.auditLog.findUnique({ where: { id: auditEntry.id } })
				]);

				expect(restoredAsset?.code).toBe(asset.code);
				expect(restoredAsset?.status).toBe('BORROWED');
				expect(restoredLoan?.items).toHaveLength(1);
				expect(restoredLoan?.items[0].checkoutEvidenceId).toBe(evidence.id);
				expect(restoredAudit?.action).toBe('M6_BACKUP_SENTINEL_CREATED');

				// 7. Pastikan trigger append-only AuditLog (audit_log_no_update, DELETE, & TRUNCATE) TETAP AKTIF pasca-restore!
				await expect(
					restoredPrisma.auditLog.update({
						where: { id: auditEntry.id },
						data: { action: 'TAMPER_ATTEMPT' }
					})
				).rejects.toThrow(/AuditLog bersifat append-only/);

				await expect(
					restoredPrisma.auditLog.delete({
						where: { id: auditEntry.id }
					})
				).rejects.toThrow(/AuditLog bersifat append-only/);

				await expect(
					restoredPrisma.$executeRawUnsafe('TRUNCATE TABLE "AuditLog";')
				).rejects.toThrow(/AuditLog bersifat append-only/);

				// 8. Pastikan partial unique index one_active_loan_per_asset (BR-02) TETAP AKTIF pasca-restore!
				await expect(
					restoredPrisma.loanItem.create({
						data: {
							loanId: loan.id,
							assetId: asset.id
						}
					})
				).rejects.toThrow();
			} finally {
				if (restoredPrisma) {
					await restoredPrisma.$disconnect();
				}
				await dropDatabaseForVerification({
					adminDbUrl: sourceDbUrl,
					dbNameToDrop: restoreDbName
				}).catch(() => {});
				fs.rmSync(tempRoot, { recursive: true, force: true });
			}
		}, 45_000);
	});

	describe('3. Kelengkapan Dokumentasi Operasional, Variabel Lingkungan, & SOP Pengguna Siap Cetak (M6)', () => {
		it('memastikan .env.example, docs/DEPLOY.md, dan docs/SOP_PENGGUNA.md memuat seluruh variabel M5/2A/M6, prosedur backup-restore terverifikasi, serta panduan operasional lapangan lengkap', () => {
			const root = process.cwd();
			const envExample = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
			const deployDoc = fs.readFileSync(path.join(root, 'docs/DEPLOY.md'), 'utf8');
			const sopDoc = fs.readFileSync(path.join(root, 'docs/SOP_PENGGUNA.md'), 'utf8');

			for (const requiredEnvVar of [
				'PUBLIC_BASE_URL=',
				'PUBLIC_API_BASE_URL=',
				'JOBS_ENABLED=',
				'TICKET_AUTO_CLOSE_DAYS=',
				'TELEGRAM_BOT_TOKEN=',
				'TELEGRAM_IT_GROUP_CHAT_ID=',
				'WHATSAPP_WEBHOOK_URL=',
				'WHATSAPP_WEBHOOK_SECRET=',
				'IT_ESCALATION_SUPERVISOR_CONTACT='
			]) {
				expect(envExample).toContain(requiredEnvVar);
			}

			for (const deployTopic of [
				'PUBLIC_BASE_URL',
				'TELEGRAM_BOT_TOKEN',
				'WHATSAPP_WEBHOOK_URL',
				'scripts/backup-restore.mjs',
				'build:mobile',
				'/api/v1/health'
			]) {
				expect(deployDoc).toContain(deployTopic);
			}

			expect(sopDoc).not.toContain('kerangka awal SOP Pengguna');
			for (const sopTopic of [
				'/m/cart',
				'Berita Acara',
				'/m/tickets',
				'/lapor/',
				'/m/sync',
				'mock location'
			]) {
				expect(sopDoc).toContain(sopTopic);
			}
		});
	});
});
