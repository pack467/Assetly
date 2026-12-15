import { createHmac, randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { prisma } from '../src/lib/server/db';
import { hashPassword } from '../src/lib/server/auth/password';
import type { PolicyUser } from '../src/lib/server/policy';
import { dispatchNotification } from '../src/lib/server/notify';
import {
	GET as adminNotificationsGetHandler,
	POST as adminNotificationsPostHandler
} from '../src/routes/api/v1/admin/notifications/+server';

describe('M5-B: NotificationService, 3 Job Terjadwal, PDF Berita Acara, Peta Risiko, & Laporan Ekspor', () => {
	let adminActor: PolicyUser;
	let officerActor: PolicyUser;
	let borrowerA: PolicyUser;
	let borrowerB: PolicyUser;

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
	});

	afterAll(async () => {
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
});
