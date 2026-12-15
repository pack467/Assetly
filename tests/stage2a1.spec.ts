import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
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
import { POST as ticketTasksPostHandler } from '../src/routes/api/v1/support-tickets/[id]/tasks/+server';
import { PATCH as ticketTaskPatchHandler } from '../src/routes/api/v1/support-tickets/[id]/tasks/[taskId]/+server';
import { POST as ticketFollowupsPostHandler } from '../src/routes/api/v1/support-tickets/[id]/followups/+server';
import { stripPrivateHelpdeskDataDeep } from '../src/lib/server/dto';
import { runTicketSlaAndAutoCloseJob } from '../src/lib/server/jobs';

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
				priority: 2,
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

	describe('3. Sub-Task Teknisi (TicketTask + Worklog), Follow-up Lampiran Foto, & Uji Deny-by-Default Private Note', () => {
		it('mengelola Sub-Task & worklog menit teknisi, menolak BORROWER menulis Private Note (403), dan menjamin deny-by-default bahwa isPrivate: true TIDAK PERNAH bocor ke BORROWER di endpoint mana pun', async () => {
			const PRIVATE_SENTINEL = `RAHASIA_INTERNAL_IT_SENTINEL_${randomUUID()}`;

			// Buat tiket baru oleh borrowerA
			const createReq = new Request('http://itam.internal/api/v1/support-tickets', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					categoryId: incidentCategoryId,
					priority: 2,
					title: 'WiFi Ruang Rapat B sering putus tiap jam 10 pagi',
					description: 'Koneksi terputus saat video conference lebih dari 10 peserta.'
				})
			});
			const resCreated = await supportTicketsPostHandler({
				url: new URL(createReq.url),
				request: createReq,
				locals: { requestId: 'req-p-c', user: makeLocalsUser(borrowerA), sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(resCreated.status).toBe(201);
			const ticketId: string = (await resCreated.json()).ticket.id;

			const callAddFollowup = async (actor: PolicyUser, body: Record<string, unknown>) => {
				const u = new URL(`http://itam.internal/api/v1/support-tickets/${ticketId}/followups`);
				return ticketFollowupsPostHandler({
					url: u,
					request: new Request(u.toString(), {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(body)
					}),
					params: { id: ticketId },
					locals: {
						requestId: `req-fu-${randomUUID()}`,
						user: makeLocalsUser(actor),
						sessionId: null
					},
					getClientAddress: () => '127.0.0.1'
				} as never);
			};

			const callCreateTask = async (actor: PolicyUser, body: Record<string, unknown>) => {
				const u = new URL(`http://itam.internal/api/v1/support-tickets/${ticketId}/tasks`);
				return ticketTasksPostHandler({
					url: u,
					request: new Request(u.toString(), {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(body)
					}),
					params: { id: ticketId },
					locals: {
						requestId: `req-tk-${randomUUID()}`,
						user: makeLocalsUser(actor),
						sessionId: null
					},
					getClientAddress: () => '127.0.0.1'
				} as never);
			};

			const callPatchTask = async (
				actor: PolicyUser,
				taskId: string,
				body: Record<string, unknown>
			) => {
				const u = new URL(
					`http://itam.internal/api/v1/support-tickets/${ticketId}/tasks/${taskId}`
				);
				return ticketTaskPatchHandler({
					url: u,
					request: new Request(u.toString(), {
						method: 'PATCH',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(body)
					}),
					params: { id: ticketId, taskId },
					locals: {
						requestId: `req-tkp-${randomUUID()}`,
						user: makeLocalsUser(actor),
						sessionId: null
					},
					getClientAddress: () => '127.0.0.1'
				} as never);
			};

			// 1. BORROWER ditolak 403 saat mencoba membuat Sub-Task maupun menulis Private Note
			expect((await callCreateTask(borrowerA, { title: 'Cek Access Point' })).status).toBe(403);
			expect(
				(
					await callAddFollowup(borrowerA, {
						body: 'Coba kirim catatan rahasia sebagai peminjam',
						isPrivate: true
					})
				).status
			).toBe(403);

			// 2. Komentar tambahan dari pelapor sendiri (BORROWER) TIDAK mengisi firstRespondedAt teknisi
			const resBorrowerReply1 = await callAddFollowup(borrowerA, {
				body: 'Tambahan info: SSID yang dipakai adalah OFFICE-5G.',
				isPrivate: false
			});
			expect(resBorrowerReply1.status).toBe(201);
			const afterBorrowerReply = await prisma.supportTicket.findUniqueOrThrow({
				where: { id: ticketId }
			});
			expect(afterBorrowerReply.firstRespondedAt).toBeNull();

			// 3. OFFICER menulis Private Note (isPrivate: true) dengan teks sentinel rahasia
			const resPrivateNote = await callAddFollowup(officerActor, {
				body: `Catatan diagnostik internal VLAN & kredensial controller: ${PRIVATE_SENTINEL}`,
				isPrivate: true
			});
			expect(resPrivateNote.status).toBe(201);

			// 4. OFFICER membalas publik dengan lampiran foto EvidencePurpose.TICKET -> firstRespondedAt terisi otomatis
			const ticketEv = await prisma.evidence.create({
				data: {
					purpose: 'TICKET',
					imageKey: `ticket/2a1-${randomUUID()}.jpg`,
					userId: officerActor.id,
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

			const resPublicOfficerReply = await callAddFollowup(officerActor, {
				body: 'Tim IT sudah mengecek Access Point Ruang Rapat B dan mengganti kanal interferensi.',
				isPrivate: false,
				evidenceId: ticketEv.id
			});
			expect(resPublicOfficerReply.status).toBe(201);

			const afterTechReply = await prisma.supportTicket.findUniqueOrThrow({
				where: { id: ticketId }
			});
			expect(afterTechReply.firstRespondedAt).not.toBeNull();

			// Foto TICKET yang sama tidak boleh dipakai ulang di followup kedua (409 DUPLICATE_OPERATION)
			const resReuseEv = await callAddFollowup(officerActor, {
				body: 'Coba pakai ulang foto yang sama',
				isPrivate: false,
				evidenceId: ticketEv.id
			});
			expect(resReuseEv.status).toBe(409);

			// 5. OFFICER memecah 2 Sub-Task dan mencatat worklog menit pengerjaan
			const resTask1 = await callCreateTask(officerActor, {
				title: 'Scan interferensi kanal 5GHz di Ruang Rapat B',
				assigneeId: officerActor.id,
				spentMinutes: 20,
				sortOrder: 1
			});
			expect(resTask1.status).toBe(201);
			const task1Id: string = (await resTask1.json()).task.id;

			const resTask2 = await callCreateTask(officerActor, {
				title: 'Update firmware Access Point & uji beban',
				assigneeId: officerActor.id,
				spentMinutes: 15,
				sortOrder: 2
			});
			expect(resTask2.status).toBe(201);

			// BORROWER ditolak 403 saat mencoba PATCH task
			expect((await callPatchTask(borrowerA, task1Id, { status: 'DONE' })).status).toBe(403);

			const resPatchTask1 = await callPatchTask(officerActor, task1Id, {
				status: 'DONE',
				spentMinutes: 30
			});
			expect(resPatchTask1.status).toBe(200);
			const patchedTask1 = (await resPatchTask1.json()).task;
			expect(patchedTask1.status).toBe('DONE');
			expect(patchedTask1.completedAt).not.toBeNull();

			// 6. Verifikasi OFFICER & ADMIN DAPAT melihat Private Note beserta totalSpentMinutes (30 + 15 = 45 menit)
			const staffDetailUrl = new URL(`http://itam.internal/api/v1/support-tickets/${ticketId}`);
			const resStaffDetail = await supportTicketDetailGetHandler({
				url: staffDetailUrl,
				request: new Request(staffDetailUrl.toString()),
				params: { id: ticketId },
				locals: { requestId: 'req-sd-staff', user: makeLocalsUser(officerActor), sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(resStaffDetail.status).toBe(200);
			const staffDetailText = await resStaffDetail.text();
			expect(staffDetailText).toContain(PRIVATE_SENTINEL);
			const staffDetailJson = JSON.parse(staffDetailText);
			expect(staffDetailJson.ticket.totalSpentMinutes).toBe(45);

			// 7. UJI DENY-BY-DEFAULT MENYELURUH UNTUK BORROWER DI SEMUA ENDPOINT!
			// (a) GET /api/v1/support-tickets (daftar)
			const borListUrl = new URL('http://itam.internal/api/v1/support-tickets');
			const resBorList = await supportTicketsGetHandler({
				url: borListUrl,
				request: new Request(borListUrl.toString()),
				locals: { requestId: 'req-bd-1', user: makeLocalsUser(borrowerA), sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(resBorList.status).toBe(200);

			// (b) GET /api/v1/support-tickets/[id] (detail)
			const resBorDetail = await supportTicketDetailGetHandler({
				url: staffDetailUrl,
				request: new Request(staffDetailUrl.toString()),
				params: { id: ticketId },
				locals: { requestId: 'req-bd-2', user: makeLocalsUser(borrowerA), sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(resBorDetail.status).toBe(200);

			// (c) POST /api/v1/support-tickets/[id]/followups (respons setelah pelapor membalas)
			const resBorFollowup = await callAddFollowup(borrowerA, {
				body: 'Baik pak, kami pantau pagi ini sudah stabil.'
			});
			expect(resBorFollowup.status).toBe(201);

			// (d) Tandai SOLVED oleh teknisi, lalu periksa respons POST /api/v1/support-tickets/[id]/confirm oleh BORROWER
			await supportTicketPatchHandler({
				url: staffDetailUrl,
				request: new Request(staffDetailUrl.toString(), {
					method: 'PATCH',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						status: 'SOLVED',
						solutionSummary: 'Kanal 5GHz dikunci ke non-DFS dan firmware diperbarui.'
					})
				}),
				params: { id: ticketId },
				locals: { requestId: 'req-bd-solve', user: makeLocalsUser(officerActor), sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);

			const confirmUrl = new URL(`http://itam.internal/api/v1/support-tickets/${ticketId}/confirm`);
			const resBorConfirm = await supportTicketConfirmPostHandler({
				url: confirmUrl,
				request: new Request(confirmUrl.toString(), {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ action: 'CLOSE', satisfactionRating: 5 })
				}),
				params: { id: ticketId },
				locals: { requestId: 'req-bd-3', user: makeLocalsUser(borrowerA), sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(resBorConfirm.status).toBe(200);

			function assertNoPrivateOrForbiddenLeak(rawText: string) {
				expect(rawText).not.toContain(PRIVATE_SENTINEL);
				expect(rawText).not.toContain('"isPrivate":true');
				expect(rawText).not.toContain('"rootCauseNote"');
				for (const forbiddenKey of [
					'"qrToken"',
					'"qrSvg"',
					'"latitude"',
					'"longitude"',
					'"accuracyM"',
					'"distanceToLocationM"',
					'"isMockLocation"',
					'"riskLevel"',
					'"riskReasons"',
					'"clockSkewSec"',
					'"rawClockSkewSec"',
					'"offlineDelaySec"',
					'"imageKey"'
				]) {
					expect(rawText).not.toContain(forbiddenKey);
				}
			}

			for (const res of [resBorList, resBorDetail, resBorFollowup, resBorConfirm]) {
				const raw = await res.text();
				assertNoPrivateOrForbiddenLeak(raw);
			}

			// (e) Uji unit penjaga rekursif stripPrivateHelpdeskDataDeep pada struktur bersarang dalam
			const nestedSample = {
				ticket: {
					followups: [
						{ id: '1', body: 'Publik', isPrivate: false },
						{ id: '2', body: PRIVATE_SENTINEL, isPrivate: true }
					],
					extraNested: {
						singlePrivate: { id: '3', body: PRIVATE_SENTINEL, isPrivate: true },
						rootCauseNote: 'Rahasia post-mortem internal'
					}
				}
			};
			const strippedForBorrower = stripPrivateHelpdeskDataDeep(borrowerA, nestedSample);
			expect(JSON.stringify(strippedForBorrower)).not.toContain(PRIVATE_SENTINEL);
			expect(JSON.stringify(strippedForBorrower)).not.toContain('rootCauseNote');
			expect(strippedForBorrower.ticket.followups).toHaveLength(1);
			expect(strippedForBorrower.ticket.extraNested.singlePrivate).toBeNull();
		});
	});

	describe('4. Job Terjadwal Peringatan SLA & Auto-Close Tiket SOLVED (runTicketSlaAndAutoCloseJob, TICKET_AUTO_CLOSE_DAYS=3)', () => {
		it('mengirim peringatan SLA < 15 menit & Overdue secara idempoten (1x per ambang) serta menutup otomatis tiket SOLVED yang lewat 3 hari menjadi CLOSED + AuditLog', async () => {
			// Buat tiket baru untuk diuji ambang SLA-nya
			const createReq = new Request('http://itam.internal/api/v1/support-tickets', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					categoryId: incidentCategoryId,
					priority: 2,
					title: 'Koneksi VPN cabang lambat untuk uji Job SLA',
					description: 'Ping ke server pusat > 400 ms.'
				})
			});
			const resCreated = await supportTicketsPostHandler({
				url: new URL(createReq.url),
				request: createReq,
				locals: { requestId: 'req-sla-c', user: makeLocalsUser(borrowerA), sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(resCreated.status).toBe(201);
			const slaTicket = (await resCreated.json()).ticket;
			const slaTicketId: string = slaTicket.id;
			const respondDue = new Date(slaTicket.firstRespondDueAt);
			const resolveDue = new Date(slaTicket.resolveDueAt);

			const sentUrls: string[] = [];
			const mockFetch: typeof fetch = async (input) => {
				sentUrls.push(String(input));
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			};
			const notifyConfig = {
				telegramBotToken: '777:SLA_BOT_TOKEN',
				telegramDefaultChatId: '-100777888',
				whatsappWebhookUrl: 'https://wa.internal/sla',
				whatsappWebhookSecret: 'sla-secret',
				supervisorContact: '628999000111'
			};

			// 1. Saat sisa waktu SLA respon = 10 menit (< 15 menit) -> peringatan terkirim 1x, panggilan ulang terdeduplikasi
			const tWarnRespond = new Date(respondDue.getTime() - 10 * 60_000);
			const warnRun1 = await runTicketSlaAndAutoCloseJob({
				now: tWarnRespond,
				ticketIdsFilter: [slaTicketId],
				notifyOptions: { fetchFn: mockFetch, config: notifyConfig }
			});
			expect(warnRun1.summary.slaWarningsNew).toBeGreaterThanOrEqual(1);

			const warnRun2 = await runTicketSlaAndAutoCloseJob({
				now: tWarnRespond,
				ticketIdsFilter: [slaTicketId],
				notifyOptions: { fetchFn: mockFetch, config: notifyConfig }
			});
			expect(warnRun2.summary.slaWarningsNew).toBe(0);
			expect(warnRun2.summary.deduplicated).toBeGreaterThanOrEqual(1);

			// 2. Saat melewati batas SLA penyelesaian (Overdue) -> alert breach terkirim 1x, panggilan ulang terdeduplikasi
			const tBreachResolve = new Date(resolveDue.getTime() + 10 * 60_000);
			const breachRun1 = await runTicketSlaAndAutoCloseJob({
				now: tBreachResolve,
				ticketIdsFilter: [slaTicketId],
				notifyOptions: { fetchFn: mockFetch, config: notifyConfig }
			});
			expect(breachRun1.summary.slaBreachesNew).toBeGreaterThanOrEqual(1);

			const breachRun2 = await runTicketSlaAndAutoCloseJob({
				now: tBreachResolve,
				ticketIdsFilter: [slaTicketId],
				notifyOptions: { fetchFn: mockFetch, config: notifyConfig }
			});
			expect(breachRun2.summary.slaBreachesNew).toBe(0);

			// 3. Teknisi menyelesaikan tiket (SOLVED), lalu setelah lewat TICKET_AUTO_CLOSE_DAYS=3 hari tanpa sanggahan -> otomatis CLOSED + AuditLog
			const solvedAtTime = new Date();
			await prisma.supportTicket.update({
				where: { id: slaTicketId },
				data: {
					status: 'SOLVED',
					firstRespondedAt: solvedAtTime,
					solvedAt: solvedAtTime,
					solutionSummary: 'Routing tabel BGP ISP cabang diperbaiki.'
				}
			});

			// Baru lewat 2 hari (< 3 hari) -> BELUM ditutup otomatis
			const tPlus2Days = new Date(solvedAtTime.getTime() + 2 * 86400_000);
			const autoCloseEarly = await runTicketSlaAndAutoCloseJob({
				now: tPlus2Days,
				autoCloseDays: 3,
				ticketIdsFilter: [slaTicketId],
				notifyOptions: { fetchFn: mockFetch, config: notifyConfig }
			});
			expect(autoCloseEarly.summary.autoClosedCount).toBe(0);

			// Lewat 3.1 hari (>= 3 hari) -> otomatis menjadi CLOSED + menulis AuditLog SUPPORT_TICKET_AUTO_CLOSED
			const tPlus3Days = new Date(solvedAtTime.getTime() + 3.1 * 86400_000);
			const autoCloseDue = await runTicketSlaAndAutoCloseJob({
				now: tPlus3Days,
				autoCloseDays: 3,
				ticketIdsFilter: [slaTicketId],
				notifyOptions: { fetchFn: mockFetch, config: notifyConfig }
			});
			expect(autoCloseDue.summary.autoClosedCount).toBe(1);

			const closedDb = await prisma.supportTicket.findUniqueOrThrow({
				where: { id: slaTicketId }
			});
			expect(closedDb.status).toBe('CLOSED');
			expect(closedDb.closedAt).not.toBeNull();

			const autoCloseAudit = await prisma.auditLog.findFirst({
				where: {
					entityType: 'SupportTicket',
					entityId: slaTicketId,
					action: 'SUPPORT_TICKET_AUTO_CLOSED'
				}
			});
			expect(autoCloseAudit).not.toBeNull();
			expect(sentUrls.length).toBeGreaterThanOrEqual(2);
		});
	});

	describe('5. Opsi Direktori Log on Behalf / Assignee & Kepatuhan Layar SPA Helpdesk (/admin/helpdesk & /m/tickets)', () => {
		it('menyertakan opsi staffUsers & requesterUsers pada GET /api/v1/ticket-categories hanya bagi OFFICER/ADMIN (disembunyikan dari BORROWER) serta memastikan layar /admin/helpdesk dan SPA murni /m/tickets tersedia tanpa +page.server.ts atau bare fetch()', async () => {
			const catUrl = new URL('http://itam.internal/api/v1/ticket-categories?onlyActive=true');

			const resBorrower = await ticketCategoriesGetHandler({
				url: catUrl,
				request: new Request(catUrl.toString()),
				locals: { requestId: 'req-tc-bor5', user: makeLocalsUser(borrowerA), sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(resBorrower.status).toBe(200);
			const borJson = await resBorrower.json();
			expect(borJson.staffUsers).toBeUndefined();
			expect(borJson.requesterUsers).toBeUndefined();

			const resOfficer = await ticketCategoriesGetHandler({
				url: catUrl,
				request: new Request(catUrl.toString()),
				locals: { requestId: 'req-tc-off5', user: makeLocalsUser(officerActor), sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(resOfficer.status).toBe(200);
			const offJson = await resOfficer.json();
			expect(Array.isArray(offJson.staffUsers)).toBe(true);
			expect(offJson.staffUsers.some((u: { id: string }) => u.id === officerActor.id)).toBe(true);
			expect(
				offJson.staffUsers.every(
					(u: { role: string }) => u.role === 'ADMIN' || u.role === 'OFFICER'
				)
			).toBe(true);
			expect(Array.isArray(offJson.requesterUsers)).toBe(true);
			expect(offJson.requesterUsers.some((u: { id: string }) => u.id === borrowerA.id)).toBe(true);

			const rootDir = process.cwd();
			const requiredPages = [
				'src/routes/admin/helpdesk/+page.svelte',
				'src/routes/admin/helpdesk/[id]/+page.svelte',
				'src/routes/m/tickets/+page.svelte',
				'src/routes/m/tickets/[id]/+page.svelte'
			];
			for (const rel of requiredPages) {
				expect(fs.existsSync(path.join(rootDir, rel))).toBe(true);
			}

			// Pastikan /m/tickets dan /m/tickets/[id] tetap 100% SPA murni lewat mobileApi
			expect(fs.existsSync(path.join(rootDir, 'src/routes/m/tickets/+page.server.ts'))).toBe(false);
			expect(fs.existsSync(path.join(rootDir, 'src/routes/m/tickets/[id]/+page.server.ts'))).toBe(
				false
			);

			for (const mobileRel of [
				'src/routes/m/tickets/+page.svelte',
				'src/routes/m/tickets/[id]/+page.svelte'
			]) {
				const content = fs.readFileSync(path.join(rootDir, mobileRel), 'utf8');
				expect(content).toContain('mobileApi');
				expect(/(?<![.\w])fetch\s*\(/.test(content)).toBe(false);
			}
		});
	});
});
