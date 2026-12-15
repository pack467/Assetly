import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { prisma } from '../src/lib/server/db';
import { hashPassword } from '../src/lib/server/auth/password';
import type { PolicyUser } from '../src/lib/server/policy';
import {
	GET as ticketCategoriesGetHandler,
	POST as ticketCategoriesPostHandler
} from '../src/routes/api/v1/ticket-categories/+server';
import { PATCH as ticketCategoryPatchHandler } from '../src/routes/api/v1/ticket-categories/[id]/+server';

describe('Tahap 2A-1: Helpdesk Ala GLPI (SupportTicket, Kategori & SLA, Sub-Task, Follow-up Private Note, Rating, Log on Behalf, & Job SLA)', () => {
	let adminActor: PolicyUser;
	let officerActor: PolicyUser;
	let borrowerA: PolicyUser;
	let borrowerB: PolicyUser;
	let incidentCategoryId = '';
	let requestCategoryId = '';

	const makeLocalsUser = (actor: PolicyUser) => ({
		id: actor.id,
		name:
			actor.role === 'ADMIN'
				? 'Admin Helpdesk'
				: actor.role === 'OFFICER'
					? 'Teknisi IT Officer'
					: actor.id === borrowerA.id
						? 'Karyawan Pelapor A'
						: 'Karyawan Pelapor B',
		email: `${actor.id}@itam.local`,
		role: actor.role,
		isActive: actor.isActive !== false
	});

	beforeAll(async () => {
		await prisma.$connect();
		const suffix = randomUUID().slice(0, 8);
		const pwdHash = await hashPassword('Stage2a1!2026');

		const [admin, officer, borA, borB] = await Promise.all([
			prisma.user.create({
				data: {
					name: `Admin 2A1 ${suffix}`,
					email: `admin-2a1-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'ADMIN',
					isActive: true
				}
			}),
			prisma.user.create({
				data: {
					name: `Officer 2A1 ${suffix}`,
					email: `officer-2a1-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'OFFICER',
					isActive: true
				}
			}),
			prisma.user.create({
				data: {
					name: `Borrower A 2A1 ${suffix}`,
					email: `bora-2a1-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'BORROWER',
					isActive: true
				}
			}),
			prisma.user.create({
				data: {
					name: `Borrower B 2A1 ${suffix}`,
					email: `borb-2a1-${suffix}@itam.local`,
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

	describe('1. Kategori Tiket Helpdesk & Target SLA (/api/v1/ticket-categories)', () => {
		it('mengizinkan hanya ADMIN membuat/mengubah kategori SLA + AuditLog, menolak duplikasi nama, dan mengizinkan semua peran membaca daftar kategori aktif', async () => {
			const suffix = randomUUID().slice(0, 6);

			const callCreateCat = async (actor: PolicyUser, body: Record<string, unknown>) => {
				const req = new Request('http://itam.internal/api/v1/ticket-categories', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(body)
				});
				return ticketCategoriesPostHandler({
					url: new URL(req.url),
					request: req,
					locals: {
						requestId: `req-tc-post-${randomUUID()}`,
						user: makeLocalsUser(actor),
						sessionId: null
					},
					getClientAddress: () => '127.0.0.1'
				} as never);
			};

			// 1. OFFICER dan BORROWER ditolak 403 saat mencoba membuat kategori tiket
			expect(
				(
					await callCreateCat(officerActor, {
						name: `Jaringan & WiFi ${suffix}`,
						defaultType: 'INCIDENT',
						responseSlaMinutes: 30,
						resolveSlaMinutes: 240
					})
				).status
			).toBe(403);
			expect(
				(
					await callCreateCat(borrowerA, {
						name: `Jaringan & WiFi ${suffix}`,
						defaultType: 'INCIDENT',
						responseSlaMinutes: 30,
						resolveSlaMinutes: 240
					})
				).status
			).toBe(403);
			expect(borrowerB.role).toBe('BORROWER');

			// 2. ADMIN membuat 2 kategori (INCIDENT & SERVICE_REQUEST)
			const resInc = await callCreateCat(adminActor, {
				name: `Jaringan & WiFi ${suffix}`,
				defaultType: 'INCIDENT',
				responseSlaMinutes: 30,
				resolveSlaMinutes: 180
			});
			expect(resInc.status).toBe(201);
			const incJson = await resInc.json();
			incidentCategoryId = incJson.category.id;
			expect(incJson.category.responseSlaMinutes).toBe(30);
			expect(incJson.category.resolveSlaMinutes).toBe(180);

			// Duplikasi nama kategori (case-insensitive) wajib ditolak
			const resDup = await callCreateCat(adminActor, {
				name: `jaringan & wifi ${suffix}`,
				defaultType: 'INCIDENT',
				responseSlaMinutes: 30,
				resolveSlaMinutes: 180
			});
			expect([400, 409]).toContain(resDup.status);

			const resReq = await callCreateCat(adminActor, {
				name: `Instalasi Software & Akun ${suffix}`,
				defaultType: 'SERVICE_REQUEST',
				responseSlaMinutes: 60,
				resolveSlaMinutes: 480
			});
			expect(resReq.status).toBe(201);
			requestCategoryId = (await resReq.json()).category.id;
			expect(requestCategoryId).toBeTruthy();

			// 3. PATCH oleh non-ADMIN ditolak 403, oleh ADMIN berhasil + AuditLog
			const patchUrl = new URL(
				`http://itam.internal/api/v1/ticket-categories/${incidentCategoryId}`
			);
			const resOfficerPatch = await ticketCategoryPatchHandler({
				url: patchUrl,
				request: new Request(patchUrl.toString(), {
					method: 'PATCH',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ responseSlaMinutes: 45 })
				}),
				params: { id: incidentCategoryId },
				locals: { requestId: 'req-tc-p1', user: makeLocalsUser(officerActor), sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(resOfficerPatch.status).toBe(403);

			const resAdminPatch = await ticketCategoryPatchHandler({
				url: patchUrl,
				request: new Request(patchUrl.toString(), {
					method: 'PATCH',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ responseSlaMinutes: 45, resolveSlaMinutes: 240 })
				}),
				params: { id: incidentCategoryId },
				locals: { requestId: 'req-tc-p2', user: makeLocalsUser(adminActor), sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(resAdminPatch.status).toBe(200);
			const patchedJson = await resAdminPatch.json();
			expect(patchedJson.category.responseSlaMinutes).toBe(45);

			const catAudits = await prisma.auditLog.findMany({
				where: { entityType: 'TicketCategory', entityId: incidentCategoryId }
			});
			expect(catAudits.map((a) => a.action)).toEqual(
				expect.arrayContaining(['TICKET_CATEGORY_CREATED', 'TICKET_CATEGORY_UPDATED'])
			);

			// 4. BORROWER dapat membaca daftar kategori aktif lewat GET /api/v1/ticket-categories?onlyActive=true
			const listUrl = new URL('http://itam.internal/api/v1/ticket-categories?onlyActive=true');
			const resBorrowerList = await ticketCategoriesGetHandler({
				url: listUrl,
				request: new Request(listUrl.toString()),
				locals: { requestId: 'req-tc-g1', user: makeLocalsUser(borrowerA), sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(resBorrowerList.status).toBe(200);
			const listJson = await resBorrowerList.json();
			expect(listJson.items.some((c: { id: string }) => c.id === incidentCategoryId)).toBe(true);
		});
	});
});
