import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prisma } from '../src/lib/server/db';

describe('Batch B: Integritas Data, Konkurensi (Advisory Locks L0-L5), & Indeks Database', () => {
	let testUserId = '';
	let testCategoryId = '';

	beforeAll(async () => {
		await prisma.$connect();
		const suffix = randomUUID().slice(0, 8);
		const user = await prisma.user.create({
			data: {
				name: `Penguji Batch B ${suffix}`,
				email: `batch-b-${suffix}@itam.local`,
				passwordHash: 'hash',
				role: 'OFFICER',
				isActive: true
			}
		});
		testUserId = user.id;

		const cat = await prisma.category.create({
			data: {
				name: `Kategori Batch B ${suffix}`,
				requiresApproval: false
			}
		});
		testCategoryId = cat.id;
	});

	afterAll(async () => {
		await prisma.$disconnect();
	});

	describe('1. Constraint Skema AuditLog (#12 DB) & Indeks Unik Parsial / Performa (#18 DB)', () => {
		it('mengatur FK AuditLog.actorId menjadi ON DELETE RESTRICT dan memblokir TRUNCATE pada AuditLog', async () => {
			const fkRows = await prisma.$queryRaw<Array<{ confdeltype: string }>>`
				SELECT confdeltype::text AS confdeltype
				FROM pg_constraint
				WHERE conname = 'AuditLog_actorId_fkey'
			`;
			expect(fkRows).toHaveLength(1);
			// 'r' = ON DELETE RESTRICT (sebelumnya 'n' = ON DELETE SET NULL yang konflik dengan trigger append-only)
			expect(fkRows[0].confdeltype).toBe('r');

			// Jalankan TRUNCATE di dalam transaksi yang selalu di-rollback agar aman bila sebelum migrasi belum terblokir
			await expect(
				prisma.$transaction(async (tx) => {
					await tx.$executeRawUnsafe('TRUNCATE TABLE "AuditLog"');
					throw new Error('ROLLBACK_GUARD_IF_NOT_BLOCKED');
				})
			).rejects.toThrowError(/AuditLog bersifat append-only/);
		});

		it('mendaftarkan seluruh partial unique index, expression index, dan B-tree index Batch B serta menolak duplikasi di level PostgreSQL', async () => {
			const expectedIndexes = [
				'loan_item_checkout_evidence_unique',
				'loan_item_return_evidence_unique',
				'handover_evidence_unique',
				'one_open_shift_per_user',
				'asset_serial_number_ci_unique',
				'audit_log_shift_evidence_idx',
				'Handover_giverId_idx',
				'Handover_receiverId_idx',
				'AuditLog_action_createdAt_idx',
				'AuditLog_actorId_createdAt_idx',
				'Asset_homeLocationId_idx',
				'Asset_nextMaintenanceAt_idx',
				'Session_userId_revokedAt_expiresAt_idx',
				'Session_expiresAt_idx'
			];

			const pgIndexes = await prisma.$queryRaw<Array<{ indexname: string }>>`
				SELECT indexname
				FROM pg_indexes
				WHERE schemaname = 'public'
			`;
			const existingNames = new Set(pgIndexes.map((r) => r.indexname));
			for (const idx of expectedIndexes) {
				expect(existingNames.has(idx), `Indeks ${idx} belum ada di PostgreSQL`).toBe(true);
			}

			// Uji constraint DB: nomor seri duplikat beda huruf besar/kecil ditolak PostgreSQL
			const sn = `SN-BATCHB-${randomUUID().slice(0, 8)}`;
			await prisma.asset.create({
				data: {
					code: `AST-SN1-${randomUUID().slice(0, 6).toUpperCase()}`,
					qrToken: `qr-${randomUUID()}`,
					name: 'Aset SN 1',
					categoryId: testCategoryId,
					serialNumber: sn.toUpperCase()
				}
			});

			await expect(
				prisma.asset.create({
					data: {
						code: `AST-SN2-${randomUUID().slice(0, 6).toUpperCase()}`,
						qrToken: `qr-${randomUUID()}`,
						name: 'Aset SN 2 Duplikat Case-Insensitive',
						categoryId: testCategoryId,
						serialNumber: `  ${sn.toLowerCase()}  `
					}
				})
			).rejects.toThrow();

			// Uji constraint DB: satu user tidak boleh memiliki dua Shift OPEN bersamaan
			const openShift1 = await prisma.shift.create({
				data: {
					userId: testUserId,
					status: 'OPEN',
					note: 'Shift Uji Constraint 1'
				}
			});
			try {
				await expect(
					prisma.shift.create({
						data: {
							userId: testUserId,
							status: 'OPEN',
							note: 'Shift Uji Constraint 2 Duplikat'
						}
					})
				).rejects.toThrow();
			} finally {
				await prisma.shift.update({
					where: { id: openShift1.id },
					data: { status: 'CLOSED', closedAt: new Date() }
				});
			}
		});
	});
});
