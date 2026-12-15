import { createHmac, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { prisma } from '../src/lib/server/db';
import { hashPassword } from '../src/lib/server/auth/password';
import type { PolicyUser } from '../src/lib/server/policy';
import { createAsset } from '../src/lib/server/services/assetService';
import { confirmHandover, createHandover } from '../src/lib/server/services/handoverService';
import { createLoan, returnLoanItem } from '../src/lib/server/services/loanService';
import {
	deletePrivateEvidenceFile,
	generateEvidenceImageKey,
	savePrivateEvidenceFile
} from '../src/lib/server/storage';
import { dispatchNotification } from '../src/lib/server/notify';
import {
	runEvidenceRetentionJob,
	runOverdueEscalationJob,
	runPeriodicMaintenanceJob
} from '../src/lib/server/jobs';
import {
	GET as adminNotificationsGetHandler,
	POST as adminNotificationsPostHandler
} from '../src/routes/api/v1/admin/notifications/+server';
import {
	GET as adminJobsGetHandler,
	POST as adminJobsPostHandler
} from '../src/routes/api/v1/admin/jobs/+server';
import { GET as handoverDocumentGetHandler } from '../src/routes/api/v1/handovers/[id]/document/+server';
import { GET as riskEvidencesGetHandler } from '../src/routes/api/v1/risk/evidences/+server';
import { GET as reportsKindGetHandler } from '../src/routes/api/v1/reports/[kind]/+server';

describe('M5-B: NotificationService, 3 Job Terjadwal, PDF Berita Acara, Peta Risiko, & Laporan Ekspor', () => {
	let adminActor: PolicyUser;
	let officerActor: PolicyUser;
	let borrowerA: PolicyUser;
	let borrowerB: PolicyUser;
	let categoryId = '';
	let locationId = '';
	const createdEvidenceKeys: string[] = [];
	const VALID_JPEG = Buffer.from([
		0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9
	]);

	beforeAll(async () => {
		await prisma.$connect();
		const suffix = randomUUID().slice(0, 8);
		const pwdHash = await hashPassword('M5bPass!2026');

		const [admin, officer, borA, borB] = await Promise.all([
			prisma.user.create({
				data: {
					name: `Admin M5B ${suffix}`,
					email: `admin-m5b-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'ADMIN',
					isActive: true
				}
			}),
			prisma.user.create({
				data: {
					name: `Officer M5B ${suffix}`,
					email: `officer-m5b-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'OFFICER',
					isActive: true
				}
			}),
			prisma.user.create({
				data: {
					name: `Borrower A M5B ${suffix}`,
					email: `bora-m5b-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'BORROWER',
					isActive: true
				}
			}),
			prisma.user.create({
				data: {
					name: `Borrower B M5B ${suffix}`,
					email: `borb-m5b-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'BORROWER',
					isActive: true
				}
			})
		]);

		adminActor = { id: admin.id, role: 'ADMIN', isActive: true };
		officerActor = { id: officer.id, role: 'OFFICER', isActive: true };
		borrowerA = { id: borA.id, role: 'BORROWER', isActive: true };
		borrowerB = { id: borB.id, role: 'BORROWER', isActive: true };

		const [cat, loc] = await Promise.all([
			prisma.category.create({
				data: {
					name: `Kategori M5B ${suffix}`,
					requiresApproval: false,
					maintenanceIntervalDays: 90
				}
			}),
			prisma.location.create({
				data: {
					name: `Lokasi M5B ${suffix}`,
					latitude: -6.2,
					longitude: 106.8166,
					radiusM: 120,
					isActive: true
				}
			})
		]);
		categoryId = cat.id;
		locationId = loc.id;
	});

	afterAll(async () => {
		for (const key of createdEvidenceKeys) {
			await deletePrivateEvidenceFile(key);
		}
		await prisma.$disconnect();
	});

	describe('1. NotificationService (Telegram Bot API, WhatsApp Webhook HMAC, In-App & Deduplikasi)', () => {
		it('mengirim Telegram & WhatsApp Webhook ber-signature HMAC, menandai SKIPPED bila env kosong, mencegah spam via dedupeKey, dan membatasi API hanya untuk ADMIN', async () => {
			const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
			const mockFetch: typeof fetch = async (input, init) => {
				const headersObj: Record<string, string> = {};
				if (init?.headers) {
					const h = new Headers(init.headers);
					h.forEach((v, k) => {
						headersObj[k.toLowerCase()] = v;
					});
				}
				calls.push({
					url: String(input),
					headers: headersObj,
					body: typeof init?.body === 'string' ? init.body : ''
				});
				return new Response(JSON.stringify({ ok: true }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			};

			// 1. Bila kredensial kosong -> SKIPPED tanpa lempar error
			const skippedKey = `TEST_SKIP_${randomUUID()}`;
			const skippedRes = await dispatchNotification(
				{
					dedupeKey: skippedKey,
					eventType: 'TEST_EVENT',
					channel: 'TELEGRAM',
					body: 'Pesan uji tanpa token'
				},
				{
					fetchFn: mockFetch,
					config: {
						telegramBotToken: '',
						telegramDefaultChatId: '',
						whatsappWebhookUrl: '',
						whatsappWebhookSecret: ''
					}
				}
			);
			expect(skippedRes.delivery.status).toBe('SKIPPED');
			expect(calls).toHaveLength(0);

			// 2. Pengiriman Telegram sukses + deduplikasi saat dipanggil ulang dengan dedupeKey yang sama
			const tgKey = `TEST_TG_${randomUUID()}`;
			const tgConfig = {
				telegramBotToken: '123456:TEST_TOKEN_SECRET',
				telegramDefaultChatId: '-100987654321',
				whatsappWebhookUrl: 'https://wa-gateway.internal/webhook',
				whatsappWebhookSecret: 'wa-hmac-secret-2026'
			};

			const tgFirst = await dispatchNotification(
				{
					dedupeKey: tgKey,
					eventType: 'LOAN_OVERDUE_D0',
					channel: 'TELEGRAM',
					subject: 'Peringatan Keterlambatan',
					body: 'Barang AST-0001 melewati batas waktu kembali.'
				},
				{ fetchFn: mockFetch, config: tgConfig }
			);
			expect(tgFirst.delivery.status).toBe('SENT');
			expect(tgFirst.deduplicated).toBe(false);
			expect(calls).toHaveLength(1);
			expect(calls[0].url).toContain(
				'https://api.telegram.org/bot123456:TEST_TOKEN_SECRET/sendMessage'
			);

			const tgDuplicate = await dispatchNotification(
				{
					dedupeKey: tgKey,
					eventType: 'LOAN_OVERDUE_D0',
					channel: 'TELEGRAM',
					subject: 'Peringatan Keterlambatan',
					body: 'Barang AST-0001 melewati batas waktu kembali.'
				},
				{ fetchFn: mockFetch, config: tgConfig }
			);
			expect(tgDuplicate.deduplicated).toBe(true);
			expect(calls).toHaveLength(1); // Tidak mengirim HTTP ke-2!

			// 3. Pengiriman WhatsApp Webhook JSON generik + verifikasi header HMAC-SHA256
			const waKey = `TEST_WA_${randomUUID()}`;
			const waSent = await dispatchNotification(
				{
					dedupeKey: waKey,
					eventType: 'LOAN_OVERDUE_D7',
					channel: 'WHATSAPP',
					destination: '6281234567890',
					subject: 'Eskalasi H+7',
					body: 'Laporan eskalasi barang terlambat 7 hari.'
				},
				{ fetchFn: mockFetch, config: tgConfig }
			);
			expect(waSent.delivery.status).toBe('SENT');
			expect(calls).toHaveLength(2);
			expect(calls[1].url).toBe('https://wa-gateway.internal/webhook');
			const expectedSig = `sha256=${createHmac('sha256', tgConfig.whatsappWebhookSecret).update(calls[1].body).digest('hex')}`;
			expect(calls[1].headers['x-webhook-signature']).toBe(expectedSig);

			// 4. Endpoint /api/v1/admin/notifications menolak non-ADMIN (403) dan mengizinkan ADMIN (200 + uji kirim + AuditLog)
			const makeLocalsUser = (actor: PolicyUser) => ({
				id: actor.id,
				name: `User ${actor.role}`,
				email: `${actor.id}@itam.local`,
				role: actor.role,
				isActive: true
			});

			const resOfficer = await adminNotificationsGetHandler({
				url: new URL('http://itam.internal/api/v1/admin/notifications'),
				request: new Request('http://itam.internal/api/v1/admin/notifications'),
				locals: { requestId: 'req-n-1', user: makeLocalsUser(officerActor), sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(resOfficer.status).toBe(403);
			expect(borrowerA.role).toBe('BORROWER');
			expect(borrowerB.role).toBe('BORROWER');

			const resAdminList = await adminNotificationsGetHandler({
				url: new URL('http://itam.internal/api/v1/admin/notifications?pageSize=10'),
				request: new Request('http://itam.internal/api/v1/admin/notifications?pageSize=10'),
				locals: { requestId: 'req-n-2', user: makeLocalsUser(adminActor), sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(resAdminList.status).toBe(200);
			const listJson = await resAdminList.json();
			expect(Array.isArray(listJson.items)).toBe(true);
			expect(listJson.items.length).toBeGreaterThanOrEqual(3);

			const testPostReq = new Request('http://itam.internal/api/v1/admin/notifications', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					channel: 'IN_APP',
					message: 'Uji notifikasi panel Admin M5-B'
				})
			});
			const resTestPost = await adminNotificationsPostHandler({
				url: new URL(testPostReq.url),
				request: testPostReq,
				locals: { requestId: 'req-n-3', user: makeLocalsUser(adminActor), sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(resTestPost.status).toBe(201);
			const postJson = await resTestPost.json();
			expect(postJson.delivery.status).toBe('SENT');
		});
	});

	describe('2. Tiga Job Terjadwal M5 (OVERDUE_ESCALATION, PERIODIC_MAINTENANCE BR-22, EVIDENCE_RETENTION BR-18) & API /admin/jobs', () => {
		it('mengirim tepat 1 notifikasi eskalasi per tahap (H-1, H+0, H+3, H+7) secara idempoten, membuka tiket PERIODIC tanpa mengganggu barang BORROWED (BR-22), dan menghapus berkas fisik JPEG lewat masa retensi tanpa menghapus baris Evidence (BR-18)', async () => {
			async function mintRealEvidence(
				userId: string,
				purpose: 'CHECKOUT' | 'RETURN' | 'HANDOVER' | 'DAMAGE',
				receivedAtServer = new Date()
			) {
				const imageKey = generateEvidenceImageKey(purpose);
				await savePrivateEvidenceFile(imageKey, VALID_JPEG);
				createdEvidenceKeys.push(imageKey);
				return prisma.evidence.create({
					data: {
						purpose,
						imageKey,
						userId,
						takenAtDevice: receivedAtServer,
						receivedAtServer,
						gpsAvailable: true,
						latitude: -6.2,
						longitude: 106.8166,
						accuracyM: 10,
						isMockLocation: false,
						locationId,
						riskLevel: 'NORMAL'
					}
				});
			}

			// A. Uji OVERDUE_ESCALATION bertahap (H-1 -> H+0 -> H+3 -> H+7) pada satu LoanItem secara idempoten
			const { asset: escAsset } = await createAsset(adminActor, {
				name: 'Laptop Uji Eskalasi M5B',
				categoryId,
				homeLocationId: locationId
			});
			const dueAt = new Date(Date.now() + 2 * 3600_000); // 2 jam lagi dari sekarang
			const checkoutEv = await mintRealEvidence(borrowerA.id, 'CHECKOUT');
			const { loan: escLoan } = await createLoan(borrowerA, {
				purpose: 'Uji Eskalasi Keterlambatan',
				expectedReturnAt: dueAt.toISOString(),
				items: [{ assetId: escAsset.id, checkoutEvidenceId: checkoutEv.id }]
			});
			const escItemId = escLoan.items[0].id;

			const notifyCalls: string[] = [];
			const mockFetch: typeof fetch = async (input) => {
				notifyCalls.push(String(input));
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			};
			const notifyConfig = {
				telegramBotToken: '999:ESC_TOKEN',
				telegramDefaultChatId: '-100555666',
				whatsappWebhookUrl: 'https://wa.internal/hook',
				whatsappWebhookSecret: 'esc-secret',
				supervisorContact: '628111222333'
			};

			// Tahap 1: H-1 (12 jam sebelum expectedReturnAt)
			const tMinus12h = new Date(dueAt.getTime() - 12 * 3600_000);
			const runHMinus1First = await runOverdueEscalationJob({
				now: tMinus12h,
				loanItemIdsFilter: [escItemId],
				notifyOptions: { fetchFn: mockFetch, config: notifyConfig }
			});
			expect(runHMinus1First.summary.newDeliveries).toBeGreaterThanOrEqual(1);

			// Panggilan ulang pada tahap H-1 yang sama TIDAK mengirim duplikat
			const runHMinus1Repeat = await runOverdueEscalationJob({
				now: tMinus12h,
				loanItemIdsFilter: [escItemId],
				notifyOptions: { fetchFn: mockFetch, config: notifyConfig }
			});
			expect(runHMinus1Repeat.summary.newDeliveries).toBe(0);
			expect(runHMinus1Repeat.summary.deduplicated).toBeGreaterThanOrEqual(1);

			// Tahap 2: H+0 (2 jam setelah expectedReturnAt)
			const tPlus2h = new Date(dueAt.getTime() + 2 * 3600_000);
			const runD0 = await runOverdueEscalationJob({
				now: tPlus2h,
				loanItemIdsFilter: [escItemId],
				notifyOptions: { fetchFn: mockFetch, config: notifyConfig }
			});
			expect(runD0.summary.newDeliveries).toBeGreaterThanOrEqual(1);
			const runD0Repeat = await runOverdueEscalationJob({
				now: tPlus2h,
				loanItemIdsFilter: [escItemId],
				notifyOptions: { fetchFn: mockFetch, config: notifyConfig }
			});
			expect(runD0Repeat.summary.newDeliveries).toBe(0);

			// Tahap 3: H+3 (3.5 hari setelah expectedReturnAt -> mengirim juga ke Admin/Telegram Grup IT)
			const tPlus3d = new Date(dueAt.getTime() + 3.5 * 86400_000);
			const callsBeforeD3 = notifyCalls.length;
			const runD3 = await runOverdueEscalationJob({
				now: tPlus3d,
				loanItemIdsFilter: [escItemId],
				notifyOptions: { fetchFn: mockFetch, config: notifyConfig }
			});
			expect(runD3.summary.newDeliveries).toBeGreaterThanOrEqual(1);
			expect(notifyCalls.length).toBeGreaterThan(callsBeforeD3);

			// Tahap 4: H+7 (7.5 hari setelah expectedReturnAt -> mengirim juga ke penanggung jawab/atasan via WA/Telegram)
			const tPlus7d = new Date(dueAt.getTime() + 7.5 * 86400_000);
			const callsBeforeD7 = notifyCalls.length;
			const runD7 = await runOverdueEscalationJob({
				now: tPlus7d,
				loanItemIdsFilter: [escItemId],
				notifyOptions: { fetchFn: mockFetch, config: notifyConfig }
			});
			expect(runD7.summary.newDeliveries).toBeGreaterThanOrEqual(1);
			expect(notifyCalls.length).toBeGreaterThan(callsBeforeD7);
			const runD7Repeat = await runOverdueEscalationJob({
				now: tPlus7d,
				loanItemIdsFilter: [escItemId],
				notifyOptions: { fetchFn: mockFetch, config: notifyConfig }
			});
			expect(runD7Repeat.summary.newDeliveries).toBe(0);

			// B. Uji PERIODIC_MAINTENANCE & BR-22: escAsset masih BORROWED tetapi nextMaintenanceAt sudah jatuh tempo!
			await prisma.asset.update({
				where: { id: escAsset.id },
				data: { nextMaintenanceAt: new Date(Date.now() - 86400_000) }
			});

			const periodicRun1 = await runPeriodicMaintenanceJob({
				actorId: adminActor.id
			});
			expect(periodicRun1.summary.ticketsOpened).toBeGreaterThanOrEqual(1);

			// Pastikan status barang tetap BORROWED (tidak ditarik paksa - BR-22) dan tiket PERIODIC berstatus OPEN dibuat
			const stillBorrowedAsset = await prisma.asset.findUniqueOrThrow({
				where: { id: escAsset.id }
			});
			expect(stillBorrowedAsset.status).toBe('BORROWED');

			const openedPeriodicTickets = await prisma.maintenanceTicket.findMany({
				where: { assetId: escAsset.id, kind: 'PERIODIC', status: 'OPEN' }
			});
			expect(openedPeriodicTickets).toHaveLength(1);

			// Dijalankan ulang -> idempoten, tidak membuat tiket PERIODIC duplikat selama tiket OPEN masih ada
			const periodicRun2 = await runPeriodicMaintenanceJob({
				actorId: adminActor.id
			});
			const openedPeriodicAfterRepeat = await prisma.maintenanceTicket.findMany({
				where: { assetId: escAsset.id, kind: 'PERIODIC', status: 'OPEN' }
			});
			expect(openedPeriodicAfterRepeat).toHaveLength(1);
			expect(periodicRun2.ok).toBe(true);

			// Kembalikan barang pinjaman agar rapi
			const returnEv = await mintRealEvidence(borrowerA.id, 'RETURN');
			await returnLoanItem(borrowerA, escItemId, {
				returnCondition: 'NORMAL',
				evidenceId: returnEv.id
			});

			// C. Uji EVIDENCE_RETENTION (BR-18): berkas fisik JPEG lewat masa retensi dihapus, baris Evidence & AuditLog tetap utuh
			const expiredDate = new Date(Date.now() - 400 * 86400_000); // 400 hari lalu (> 365 hari)
			const expiredEv = await mintRealEvidence(borrowerA.id, 'CHECKOUT', expiredDate);
			const physicalPath = resolve(process.cwd(), '.storage', 'evidence', expiredEv.imageKey);
			expect(existsSync(physicalPath)).toBe(true);

			const retentionRun = await runEvidenceRetentionJob({
				retentionDays: 365,
				actorId: adminActor.id
			});
			expect(retentionRun.summary.purgedCount).toBeGreaterThanOrEqual(1);
			expect(existsSync(physicalPath)).toBe(false);

			const preservedEvRow = await prisma.evidence.findUnique({
				where: { id: expiredEv.id }
			});
			expect(preservedEvRow).not.toBeNull();
			expect(preservedEvRow?.purgedAt).not.toBeNull();
			expect(preservedEvRow?.purgeReason).toBe('RETENTION_EXPIRED');

			const purgeAudit = await prisma.auditLog.findFirst({
				where: {
					entityType: 'Evidence',
					entityId: expiredEv.id,
					action: 'EVIDENCE_FILE_PURGED_BY_RETENTION'
				}
			});
			expect(purgeAudit).not.toBeNull();

			// D. Endpoint /api/v1/admin/jobs menolak non-ADMIN (403) dan mengizinkan ADMIN memicu & melihat riwayat job
			const makeLocalsUser = (actor: PolicyUser) => ({
				id: actor.id,
				name: `User ${actor.role}`,
				email: `${actor.id}@itam.local`,
				role: actor.role,
				isActive: true
			});

			const resForbiddenJob = await adminJobsGetHandler({
				url: new URL('http://itam.internal/api/v1/admin/jobs'),
				request: new Request('http://itam.internal/api/v1/admin/jobs'),
				locals: { requestId: 'req-j-1', user: makeLocalsUser(officerActor), sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(resForbiddenJob.status).toBe(403);

			const triggerReq = new Request('http://itam.internal/api/v1/admin/jobs', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ jobName: 'PERIODIC_MAINTENANCE' })
			});
			const resTrigger = await adminJobsPostHandler({
				url: new URL(triggerReq.url),
				request: triggerReq,
				locals: { requestId: 'req-j-2', user: makeLocalsUser(adminActor), sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(resTrigger.status).toBe(200);

			const resListJobs = await adminJobsGetHandler({
				url: new URL('http://itam.internal/api/v1/admin/jobs?pageSize=10'),
				request: new Request('http://itam.internal/api/v1/admin/jobs?pageSize=10'),
				locals: { requestId: 'req-j-3', user: makeLocalsUser(adminActor), sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(resListJobs.status).toBe(200);
			const jobsJson = await resListJobs.json();
			expect(jobsJson.items.length).toBeGreaterThanOrEqual(3);
		});
	});

	describe('3. Generator PDF Berita Acara Serah Terima (GET /api/v1/handovers/{id}/document)', () => {
		it('menolak handover belum lengkap konfirmasi (409) & BORROWER asing (403), serta menghasilkan berkas PDF valid (%PDF-1.) yang memuat documentNo, kedua pihak, barang, dan checklist', async () => {
			const thirdSuffix = randomUUID().slice(0, 8);
			const strangerUser = await prisma.user.create({
				data: {
					name: `Borrower Asing ${thirdSuffix}`,
					email: `stranger-${thirdSuffix}@itam.local`,
					passwordHash: await hashPassword('M5bPass!2026'),
					role: 'BORROWER',
					isActive: true
				}
			});
			const strangerActor: PolicyUser = {
				id: strangerUser.id,
				role: 'BORROWER',
				isActive: true
			};

			const { asset: baAsset } = await createAsset(adminActor, {
				name: 'Proyektor Berita Acara M5B',
				categoryId,
				homeLocationId: locationId,
				accessories: [
					{ name: 'Remote Proyektor', quantity: 1 },
					{ name: 'Kabel Power', quantity: 1 }
				]
			});

			const checkoutKey = generateEvidenceImageKey('CHECKOUT');
			await savePrivateEvidenceFile(checkoutKey, VALID_JPEG);
			createdEvidenceKeys.push(checkoutKey);
			const checkoutEv = await prisma.evidence.create({
				data: {
					purpose: 'CHECKOUT',
					imageKey: checkoutKey,
					userId: borrowerA.id,
					takenAtDevice: new Date(),
					receivedAtServer: new Date(),
					gpsAvailable: true,
					latitude: -6.2,
					longitude: 106.8166,
					accuracyM: 9,
					isMockLocation: false,
					locationId,
					riskLevel: 'NORMAL'
				}
			});

			const { loan: baLoan } = await createLoan(borrowerA, {
				purpose: 'Seminar Nasional IT',
				expectedReturnAt: new Date(Date.now() + 86400_000).toISOString(),
				items: [{ assetId: baAsset.id, checkoutEvidenceId: checkoutEv.id }]
			});

			const handoverKey = generateEvidenceImageKey('HANDOVER');
			await savePrivateEvidenceFile(handoverKey, VALID_JPEG);
			createdEvidenceKeys.push(handoverKey);
			const handoverEv = await prisma.evidence.create({
				data: {
					purpose: 'HANDOVER',
					imageKey: handoverKey,
					userId: officerActor.id,
					takenAtDevice: new Date(),
					receivedAtServer: new Date(),
					gpsAvailable: true,
					latitude: -6.2,
					longitude: 106.8166,
					accuracyM: 8,
					isMockLocation: false,
					locationId,
					riskLevel: 'NORMAL'
				}
			});

			// Officer menyerahkan fisik barang awal ke borrowerA (baru pihak pemberi yang konfirmasi)
			const { handover: pendingHo } = await createHandover(officerActor, {
				loanId: baLoan.id,
				giverId: officerActor.id,
				receiverId: borrowerA.id,
				evidenceId: handoverEv.id,
				autoConfirmGiver: true
			});
			expect(pendingHo.isConfirmed).toBe(false);

			const callDocEndpoint = async (actor: PolicyUser, handoverId: string) => {
				const url = new URL(`http://itam.internal/api/v1/handovers/${handoverId}/document`);
				return handoverDocumentGetHandler({
					url,
					request: new Request(url.toString()),
					params: { id: handoverId },
					locals: {
						requestId: `req-ba-${randomUUID()}`,
						user: {
							id: actor.id,
							name: `User ${actor.role}`,
							email: `${actor.id}@itam.local`,
							role: actor.role,
							isActive: true
						},
						sessionId: null
					},
					getClientAddress: () => '127.0.0.1'
				} as never);
			};

			// 1. Handover yang belum lengkap konfirmasi kedua pihak wajib ditolak 409
			const resUnconfirmed = await callDocEndpoint(adminActor, pendingHo.id);
			expect(resUnconfirmed.status).toBe(409);

			// 2. BORROWER asing yang bukan giver, receiver, maupun borrower wajib ditolak 403
			const { handover: confirmedHo } = await confirmHandover(borrowerA, pendingHo.id, {});
			expect(confirmedHo.isConfirmed).toBe(true);
			expect(confirmedHo.documentNo).toMatch(/^BA-\d{8}-/);

			const resStranger = await callDocEndpoint(strangerActor, confirmedHo.id);
			expect(resStranger.status).toBe(403);

			// 3. Pihak terkait (borrowerA) maupun ADMIN dapat mengunduh PDF valid (%PDF-1.)
			const resPdf = await callDocEndpoint(borrowerA, confirmedHo.id);
			expect(resPdf.status).toBe(200);
			expect(resPdf.headers.get('content-type')).toContain('application/pdf');
			expect(resPdf.headers.get('content-disposition')).toContain(`${confirmedHo.documentNo}.pdf`);

			const pdfBytes = Buffer.from(await resPdf.arrayBuffer());
			const pdfRaw = pdfBytes.toString('latin1');
			expect(pdfRaw.startsWith('%PDF-1.')).toBe(true);
			expect(pdfRaw).toContain(confirmedHo.documentNo!);

			// Ekstrak teks glif halaman dari operator TJ heksadesimal PDFKit (<hex>)
			const extractedPdfPageText = Array.from(pdfRaw.matchAll(/<([0-9a-fA-F]+)>/g))
				.map((m) => (m[1].length % 2 === 0 ? Buffer.from(m[1], 'hex').toString('latin1') : ''))
				.join('');

			expect(extractedPdfPageText).toContain(confirmedHo.documentNo!);
			expect(extractedPdfPageText).toContain(baAsset.code);
			expect(extractedPdfPageText).toContain('Proyektor Berita Acara M5B');
			expect(extractedPdfPageText).toContain('Remote Proyektor');
			expect(extractedPdfPageText).toContain('Borrower A M5B');
			expect(extractedPdfPageText).toContain('Officer M5B');
		});
	});

	describe('4. Tinjau Risiko (/api/v1/risk/evidences) & Pusat Laporan Ekspor (/api/v1/reports/{kind} json|csv|xlsx|pdf)', () => {
		it('menolak non-ADMIN (403) pada endpoint risiko & laporan, menyajikan pin risiko + lokasi resmi, serta mengekspor format json, csv, xlsx, dan pdf yang valid', async () => {
			// Buat satu bukti SUSPICIOUS dengan koordinat jauh dari lokasi resmi agar terfilter di /risk/evidences & /reports/risk
			const susKey = generateEvidenceImageKey('CHECKOUT');
			await savePrivateEvidenceFile(susKey, VALID_JPEG);
			createdEvidenceKeys.push(susKey);
			const susEv = await prisma.evidence.create({
				data: {
					purpose: 'CHECKOUT',
					imageKey: susKey,
					userId: borrowerB.id,
					takenAtDevice: new Date(Date.now() - 7200_000),
					receivedAtServer: new Date(),
					clockSkewSec: 7200,
					rawClockSkewSec: 7200,
					gpsAvailable: true,
					latitude: -6.35,
					longitude: 106.95,
					accuracyM: 15,
					distanceToLocationM: 21500,
					isMockLocation: false,
					locationId,
					riskLevel: 'SUSPICIOUS',
					riskReasons: ['FAR_FROM_LOCATION_LARGE', 'CLOCK_SKEW_LARGE']
				}
			});

			const makeLocalsUser = (actor: PolicyUser) => ({
				id: actor.id,
				name: `User ${actor.role}`,
				email: `${actor.id}@itam.local`,
				role: actor.role,
				isActive: true
			});

			// 1. Non-admin (OFFICER & BORROWER) ditolak 403 pada /api/v1/risk/evidences dan /api/v1/reports/*
			const resRiskOfficer = await riskEvidencesGetHandler({
				url: new URL('http://itam.internal/api/v1/risk/evidences'),
				request: new Request('http://itam.internal/api/v1/risk/evidences'),
				locals: { requestId: 'req-rk-1', user: makeLocalsUser(officerActor), sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(resRiskOfficer.status).toBe(403);

			const resReportBorrower = await reportsKindGetHandler({
				url: new URL('http://itam.internal/api/v1/reports/loans?format=json'),
				request: new Request('http://itam.internal/api/v1/reports/loans?format=json'),
				params: { kind: 'loans' },
				locals: { requestId: 'req-rp-1', user: makeLocalsUser(borrowerA), sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(resReportBorrower.status).toBe(403);

			// 2. ADMIN membaca /api/v1/risk/evidences dengan filter riskLevel=SUSPICIOUS & reason=CLOCK_SKEW_LARGE
			const riskUrl = new URL(
				'http://itam.internal/api/v1/risk/evidences?riskLevel=SUSPICIOUS&reason=CLOCK_SKEW_LARGE&onlyWithCoords=true'
			);
			const resRiskAdmin = await riskEvidencesGetHandler({
				url: riskUrl,
				request: new Request(riskUrl.toString()),
				locals: { requestId: 'req-rk-2', user: makeLocalsUser(adminActor), sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(resRiskAdmin.status).toBe(200);
			const riskJson = await resRiskAdmin.json();
			expect(riskJson.items.some((e: { id: string }) => e.id === susEv.id)).toBe(true);
			expect(Array.isArray(riskJson.officialLocations)).toBe(true);
			expect(riskJson.officialLocations.some((l: { id: string }) => l.id === locationId)).toBe(
				true
			);

			// 3. Ekspor laporan dalam 4 format (json, csv, xlsx, pdf) untuk berbagai kind laporan
			const callReport = async (kind: string, query: string) => {
				const u = new URL(`http://itam.internal/api/v1/reports/${kind}${query}`);
				return reportsKindGetHandler({
					url: u,
					request: new Request(u.toString()),
					params: { kind },
					locals: {
						requestId: `req-rp-${randomUUID()}`,
						user: makeLocalsUser(adminActor),
						sessionId: null
					},
					getClientAddress: () => '127.0.0.1'
				} as never);
			};

			// Format JSON
			const resJson = await callReport('risk', '?format=json');
			expect(resJson.status).toBe(200);
			expect(resJson.headers.get('content-type')).toContain('application/json');
			const reportJson = await resJson.json();
			expect(reportJson.kind).toBe('risk');
			expect(Array.isArray(reportJson.columns)).toBe(true);
			expect(reportJson.rows.length).toBeGreaterThanOrEqual(1);

			// Format CSV
			const resCsv = await callReport('loans', '?format=csv');
			expect(resCsv.status).toBe(200);
			expect(resCsv.headers.get('content-type')).toContain('text/csv');
			const csvText = await resCsv.text();
			expect(csvText.length).toBeGreaterThan(10);
			expect(csvText).toContain(',');

			// Format XLSX (OOXML ZIP magic bytes PK\x03\x04)
			const resXlsx = await callReport('maintenance', '?format=xlsx');
			expect(resXlsx.status).toBe(200);
			expect(resXlsx.headers.get('content-type')).toContain(
				'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
			);
			const xlsxBuf = Buffer.from(await resXlsx.arrayBuffer());
			expect(xlsxBuf[0]).toBe(0x50); // 'P'
			expect(xlsxBuf[1]).toBe(0x4b); // 'K'

			// Format PDF (%PDF-1.)
			const resPdf = await callReport('overdue', '?format=pdf');
			expect(resPdf.status).toBe(200);
			expect(resPdf.headers.get('content-type')).toContain('application/pdf');
			const pdfBuf = Buffer.from(await resPdf.arrayBuffer());
			expect(pdfBuf.toString('latin1').startsWith('%PDF-1.')).toBe(true);

			// Kind lainnya (shifts & assets) juga lulus 200
			expect((await callReport('shifts', '?format=json')).status).toBe(200);
			expect((await callReport('assets', '?format=json')).status).toBe(200);
		});
	});
});
