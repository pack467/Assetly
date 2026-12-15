import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { prisma } from '../src/lib/server/db';
import { hashPassword } from '../src/lib/server/auth/password';
import type { PolicyUser } from '../src/lib/server/policy';
import { createAsset } from '../src/lib/server/services/assetService';
import { createMaintenanceTicket } from '../src/lib/server/services/maintenanceService';
import {
	GET as ticketCategoriesGetHandler,
	POST as ticketCategoriesPostHandler
} from '../src/routes/api/v1/ticket-categories/+server';
import { PATCH as ticketCategoryPatchHandler } from '../src/routes/api/v1/ticket-categories/[id]/+server';
import {
	GET as supportTicketsGetHandler,
	POST as supportTicketsPostHandler
} from '../src/routes/api/v1/support-tickets/+server';
import {
	GET as supportTicketDetailGetHandler,
	PATCH as supportTicketPatchHandler
} from '../src/routes/api/v1/support-tickets/[id]/+server';
import { POST as supportTicketConfirmPostHandler } from '../src/routes/api/v1/support-tickets/[id]/confirm/+server';

describe('Tahap 2A-1: Helpdesk Ala GLPI (SupportTicket, Kategori & SLA, Sub-Task, Follow-up Private Note, Rating, Log on Behalf, & Job SLA)', () => {
	let adminActor: PolicyUser;
	let officerActor: PolicyUser;
	let borrowerA: PolicyUser;
	let borrowerB: PolicyUser;
	let incidentCategoryId = '';
	let requestCategoryId = '';
	let assetCategoryId = '';
	let locationId = '';
	let primaryTicketId = '';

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

		const [assetCat, loc] = await Promise.all([
			prisma.category.create({
				data: {
					name: `Kategori Aset 2A1 ${suffix}`,
					requiresApproval: false
				}
			}),
			prisma.location.create({
				data: {
					name: `Ruang Operasional 2A1 ${suffix}`,
					latitude: -6.2,
					longitude: 106.8166,
					radiusM: 100,
					isActive: true
				}
			})
		]);
		assetCategoryId = assetCat.id;
		locationId = loc.id;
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

	describe('2. Siklus Hidup Inti SupportTicket (SLA, Log on Behalf, Urgent Alert, Isolasi BORROWER, Reopen & Rating)', () => {
		it('menghitung tenggat SLA, mengisi firstRespondedAt otomatis, mendukung Log on Behalf, memicu notifikasi Urgent, menegakkan isolasi baca BORROWER, menautkan MaintenanceTicket, serta mendukung Reopen & Close + Rating 1-5', async () => {
			const { asset: ticketAsset } = await createAsset(adminActor, {
				name: 'Printer LaserJet Lantai 2',
				categoryId: assetCategoryId,
				homeLocationId: locationId
			});

			const callCreateTicket = async (actor: PolicyUser, body: Record<string, unknown>) => {
				const req = new Request('http://itam.internal/api/v1/support-tickets', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(body)
				});
				return supportTicketsPostHandler({
					url: new URL(req.url),
					request: req,
					locals: {
						requestId: `req-st-post-${randomUUID()}`,
						user: makeLocalsUser(actor),
						sessionId: null
					},
					getClientAddress: () => '127.0.0.1'
				} as never);
			};

			const callGetDetail = async (actor: PolicyUser, id: string) => {
				const u = new URL(`http://itam.internal/api/v1/support-tickets/${id}`);
				return supportTicketDetailGetHandler({
					url: u,
					request: new Request(u.toString()),
					params: { id },
					locals: {
						requestId: `req-st-det-${randomUUID()}`,
						user: makeLocalsUser(actor),
						sessionId: null
					},
					getClientAddress: () => '127.0.0.1'
				} as never);
			};

			const callPatchTicket = async (
				actor: PolicyUser,
				id: string,
				body: Record<string, unknown>
			) => {
				const u = new URL(`http://itam.internal/api/v1/support-tickets/${id}`);
				return supportTicketPatchHandler({
					url: u,
					request: new Request(u.toString(), {
						method: 'PATCH',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(body)
					}),
					params: { id },
					locals: {
						requestId: `req-st-patch-${randomUUID()}`,
						user: makeLocalsUser(actor),
						sessionId: null
					},
					getClientAddress: () => '127.0.0.1'
				} as never);
			};

			const callConfirmTicket = async (
				actor: PolicyUser,
				id: string,
				body: Record<string, unknown>
			) => {
				const u = new URL(`http://itam.internal/api/v1/support-tickets/${id}/confirm`);
				return supportTicketConfirmPostHandler({
					url: u,
					request: new Request(u.toString(), {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(body)
					}),
					params: { id },
					locals: {
						requestId: `req-st-conf-${randomUUID()}`,
						user: makeLocalsUser(actor),
						sessionId: null
					},
					getClientAddress: () => '127.0.0.1'
				} as never);
			};

			// 1. BORROWER tidak boleh membuat tiket atas nama orang lain (403 FORBIDDEN)
			const resForbiddenOnBehalf = await callCreateTicket(borrowerA, {
				categoryId: incidentCategoryId,
				requesterId: borrowerB.id,
				title: 'Coba lapor atas nama orang lain',
				description: 'Harus ditolak server'
			});
			expect(resForbiddenOnBehalf.status).toBe(403);

			// 2. BORROWER A membuat tiket INCIDENT untuk dirinya sendiri -> kode TKT-*, tenggat SLA terhitung sesuai kategori (45m & 240m)
			const beforeCreateMs = Date.now();
			const resBorCreate = await callCreateTicket(borrowerA, {
				categoryId: incidentCategoryId,
				priority: 2,
				assetId: ticketAsset.id,
				locationId,
				title: 'Printer kertas macet terus di tray 2',
				description: 'Setiap cetak lebih dari 3 lembar selalu paper jam di tray bawah.'
			});
			expect(resBorCreate.status).toBe(201);
			const createdTicket = (await resBorCreate.json()).ticket;
			primaryTicketId = createdTicket.id;
			expect(createdTicket.code).toMatch(/^TKT-\d{6}-\d{4}$/);
			expect(createdTicket.status).toBe('NEW');
			expect(createdTicket.firstRespondedAt).toBeNull();

			const respondDiffMin = Math.round(
				(new Date(createdTicket.firstRespondDueAt).getTime() - beforeCreateMs) / 60_000
			);
			const resolveDiffMin = Math.round(
				(new Date(createdTicket.resolveDueAt).getTime() - beforeCreateMs) / 60_000
			);
			expect(respondDiffMin).toBeGreaterThanOrEqual(44);
			expect(respondDiffMin).toBeLessThanOrEqual(46);
			expect(resolveDiffMin).toBeGreaterThanOrEqual(239);
			expect(resolveDiffMin).toBeLessThanOrEqual(241);

			// 3. OFFICER membuat tiket Log on Behalf untuk BORROWER B dengan prioritas 1 (Urgent) -> memicu NotificationDelivery
			const resOnBehalf = await callCreateTicket(officerActor, {
				categoryId: requestCategoryId,
				requesterId: borrowerB.id,
				priority: 1,
				source: 'ON_BEHALF',
				title: 'Akun ERP terkunci menjelang closing bulanan',
				description: 'Dilaporkan via telepon ext 204 oleh staf Finance.'
			});
			expect(resOnBehalf.status).toBe(201);
			const onBehalfTicket = (await resOnBehalf.json()).ticket;
			expect(onBehalfTicket.source).toBe('ON_BEHALF');
			expect(onBehalfTicket.requesterId).toBe(borrowerB.id);
			expect(onBehalfTicket.createdById).toBe(officerActor.id);

			const urgentNotifs = await prisma.notificationDelivery.findMany({
				where: {
					eventType: 'TICKET_URGENT_CREATED',
					dedupeKey: { contains: onBehalfTicket.id }
				}
			});
			expect(urgentNotifs.length).toBeGreaterThanOrEqual(1);

			// 4. Isolasi BORROWER: borrowerA HANYA melihat tiket miliknya di GET /support-tickets dan ditolak 403 saat membuka detail tiket borrowerB
			const listUrlA = new URL('http://itam.internal/api/v1/support-tickets');
			const resListA = await supportTicketsGetHandler({
				url: listUrlA,
				request: new Request(listUrlA.toString()),
				locals: { requestId: 'req-st-la', user: makeLocalsUser(borrowerA), sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(resListA.status).toBe(200);
			const listAItems = (await resListA.json()).items as Array<{
				id: string;
				requesterId: string;
			}>;
			expect(listAItems.every((t) => t.requesterId === borrowerA.id)).toBe(true);
			expect(listAItems.some((t) => t.id === onBehalfTicket.id)).toBe(false);

			const resForbiddenDetail = await callGetDetail(borrowerA, onBehalfTicket.id);
			expect(resForbiddenDetail.status).toBe(403);

			// 5. BORROWER ditolak 403 saat mencoba PATCH status/assign tiket
			expect(
				(await callPatchTicket(borrowerA, primaryTicketId, { status: 'IN_PROGRESS' })).status
			).toBe(403);

			// 6. OFFICER mengambil tiket & mengubah ke IN_PROGRESS + menautkan MaintenanceTicket -> firstRespondedAt terisi otomatis
			const { ticket: linkedMaint } = await createMaintenanceTicket(officerActor, {
				assetId: ticketAsset.id,
				kind: 'REPAIR',
				problem: 'Roller penarik kertas tray 2 aus perlu diganti'
			});

			const resClaim = await callPatchTicket(officerActor, primaryTicketId, {
				assignedToId: officerActor.id,
				status: 'IN_PROGRESS',
				maintenanceTicketId: linkedMaint.id
			});
			expect(resClaim.status).toBe(200);
			const claimedTicket = (await resClaim.json()).ticket;
			expect(claimedTicket.status).toBe('IN_PROGRESS');
			expect(claimedTicket.firstRespondedAt).not.toBeNull();
			expect(claimedTicket.maintenanceTicketId).toBe(linkedMaint.id);

			// 7. OFFICER menyelesaikan tiket (SOLVED) -> wajib ada solutionSummary
			expect(
				(await callPatchTicket(officerActor, primaryTicketId, { status: 'SOLVED' })).status
			).toBe(400);

			const resSolve1 = await callPatchTicket(officerActor, primaryTicketId, {
				status: 'SOLVED',
				solutionSummary: 'Roller penarik kertas dibersihkan dan dikalibrasi ulang.'
			});
			expect(resSolve1.status).toBe(200);
			expect((await resSolve1.json()).ticket.status).toBe('SOLVED');

			// 8. Non-pemilik (borrowerB dan officer yang bukan requester) ditolak 403 melakukan confirm
			expect(
				(await callConfirmTicket(borrowerB, primaryTicketId, { action: 'CLOSE' })).status
			).toBe(403);
			expect(
				(await callConfirmTicket(officerActor, primaryTicketId, { action: 'CLOSE' })).status
			).toBe(403);

			// 9. Pelapor (borrowerA) melakukan REOPEN -> kembali ke IN_PROGRESS & reopenCount naik menjadi 1
			const resReopen = await callConfirmTicket(borrowerA, primaryTicketId, {
				action: 'REOPEN',
				reason: 'Masih macet saat mencetak kertas ukuran F4.'
			});
			expect(resReopen.status).toBe(200);
			const reopenedTicket = (await resReopen.json()).ticket;
			expect(reopenedTicket.status).toBe('IN_PROGRESS');
			expect(reopenedTicket.reopenCount).toBe(1);

			// 10. Teknisi menyelesaikan kembali (SOLVED) lalu pelapor mengonfirmasi CLOSE + Rating 5 bintang
			await callPatchTicket(officerActor, primaryTicketId, {
				status: 'SOLVED',
				solutionSummary: 'Penggantian karet pickup roller tray 2 selesai dan diuji 20 lembar F4.'
			});

			const resClose = await callConfirmTicket(borrowerA, primaryTicketId, {
				action: 'CLOSE',
				satisfactionRating: 5,
				satisfactionComment: 'Respon sangat cepat dan printer lancar kembali, terima kasih!'
			});
			expect(resClose.status).toBe(200);
			const closedTicket = (await resClose.json()).ticket;
			expect(closedTicket.status).toBe('CLOSED');
			expect(closedTicket.satisfactionRating).toBe(5);
			expect(closedTicket.closedAt).not.toBeNull();
		});
	});
});
