import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { prisma } from '../src/lib/server/db';
import { hashPassword } from '../src/lib/server/auth/password';
import type { PolicyUser } from '../src/lib/server/policy';
import { GET as locationsGetHandler } from '../src/routes/api/v1/locations/+server';
import { POST as locationQuickQrPostHandler } from '../src/routes/api/v1/locations/[id]/quick-qr/+server';
import {
	GET as outagesGetHandler,
	POST as outagesPostHandler
} from '../src/routes/api/v1/outages/+server';
import { PATCH as outagePatchHandler } from '../src/routes/api/v1/outages/[id]/+server';
import { GET as activeOutagesGetHandler } from '../src/routes/api/v1/outages/active/+server';
import { createAsset } from '../src/lib/server/services/assetService';
import { createTicketCategory } from '../src/lib/server/services/supportTicketService';
import { deletePrivateEvidenceFile, MAX_EVIDENCE_BYTES } from '../src/lib/server/storage';
import {
	GET as quickReportGetHandler,
	POST as quickReportPostHandler
} from '../src/routes/api/v1/quick-report/[token]/+server';
import {
	QUICK_REPORT_GET_MAX_PER_IP,
	QUICK_REPORT_POST_MAX_PER_IP_TOKEN,
	resetPublicRateLimitForTest
} from '../src/lib/server/http/publicRateLimit';

describe('Tahap 2A-2: QR Lapor Cepat Ruangan/Aset (/lapor/[token]) & Banner Gangguan Massal + Log Downtime', () => {
	let adminActor: PolicyUser;
	let officerActor: PolicyUser;
	let borrowerActor: PolicyUser;
	let locationId = '';

	const makeLocalsUser = (actor: PolicyUser | null) =>
		actor
			? {
					id: actor.id,
					name:
						actor.role === 'ADMIN'
							? 'Admin 2A2'
							: actor.role === 'OFFICER'
								? 'Officer 2A2'
								: 'Borrower 2A2',
					email: `${actor.id}@itam.local`,
					role: actor.role,
					isActive: actor.isActive !== false
				}
			: null;

	beforeAll(async () => {
		await prisma.$connect();
		const suffix = randomUUID().slice(0, 8);
		const pwdHash = await hashPassword('Stage2a2!2026');

		const [admin, officer, borrower] = await Promise.all([
			prisma.user.create({
				data: {
					name: `Admin 2A2 ${suffix}`,
					email: `admin-2a2-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'ADMIN',
					isActive: true
				}
			}),
			prisma.user.create({
				data: {
					name: `Officer 2A2 ${suffix}`,
					email: `officer-2a2-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'OFFICER',
					isActive: true
				}
			}),
			prisma.user.create({
				data: {
					name: `Borrower 2A2 ${suffix}`,
					email: `borrower-2a2-${suffix}@itam.local`,
					passwordHash: pwdHash,
					role: 'BORROWER',
					isActive: true
				}
			})
		]);

		adminActor = { id: admin.id, role: 'ADMIN', isActive: true };
		officerActor = { id: officer.id, role: 'OFFICER', isActive: true };
		borrowerActor = { id: borrower.id, role: 'BORROWER', isActive: true };

		const loc = await prisma.location.create({
			data: {
				name: `Ruang Meeting Utama 2A2 ${suffix}`,
				latitude: -6.201,
				longitude: 106.817,
				radiusM: 80,
				isActive: true
			}
		});
		locationId = loc.id;
	});

	afterAll(async () => {
		await prisma.$disconnect();
	});

	describe('1. Penerbitan & Rotasi QR Lapor Cepat Ruangan (POST /api/v1/locations/[id]/quick-qr)', () => {
		it('hanya mengizinkan ADMIN menerbitkan/merotasi quickReportToken acak + SVG QR + AuditLog, serta menyembunyikan quickReportToken dari BORROWER/OFFICER pada GET /api/v1/locations', async () => {
			const callQuickQr = async (actor: PolicyUser | null, targetLocId: string) => {
				const u = new URL(`http://itam.internal/api/v1/locations/${targetLocId}/quick-qr`);
				return locationQuickQrPostHandler({
					url: u,
					request: new Request(u.toString(), { method: 'POST' }),
					params: { id: targetLocId },
					locals: {
						requestId: `req-qqr-${randomUUID()}`,
						user: makeLocalsUser(actor),
						sessionId: null
					},
					getClientAddress: () => '127.0.0.1'
				} as never);
			};

			// 1. Tanpa login (401), BORROWER (403), dan OFFICER (403) wajib ditolak
			expect((await callQuickQr(null, locationId)).status).toBe(401);
			expect((await callQuickQr(borrowerActor, locationId)).status).toBe(403);
			expect((await callQuickQr(officerActor, locationId)).status).toBe(403);

			// 2. Lokasi tidak ditemukan -> 404
			expect((await callQuickQr(adminActor, randomUUID())).status).toBe(404);

			// 3. ADMIN menerbitkan QR pertama kali -> rotated: false, token acak kriptografis, SVG QR valid, AuditLog
			const resIssue = await callQuickQr(adminActor, locationId);
			expect(resIssue.status).toBe(200);
			const issuedJson = await resIssue.json();
			expect(issuedJson.rotated).toBe(false);
			expect(typeof issuedJson.quickReportToken).toBe('string');
			expect(issuedJson.quickReportToken.length).toBeGreaterThanOrEqual(20);
			expect(issuedJson.quickReportToken).not.toBe(locationId);
			expect(issuedJson.quickReportUrl).toBe(
				`http://itam.internal/lapor/${issuedJson.quickReportToken}`
			);
			expect(issuedJson.qrSvg).toContain('<svg');

			const firstToken: string = issuedJson.quickReportToken;

			// 4. ADMIN merotasi QR -> token berubah (token lama tergantikan), rotated: true, AuditLog tercatat
			const resRotate = await callQuickQr(adminActor, locationId);
			expect(resRotate.status).toBe(200);
			const rotatedJson = await resRotate.json();
			expect(rotatedJson.rotated).toBe(true);
			expect(rotatedJson.quickReportToken).not.toBe(firstToken);
			expect(rotatedJson.qrSvg).toContain('<svg');

			const dbLoc = await prisma.location.findUniqueOrThrow({ where: { id: locationId } });
			expect(dbLoc.quickReportToken).toBe(rotatedJson.quickReportToken);

			const audits = await prisma.auditLog.findMany({
				where: { entityType: 'Location', entityId: locationId },
				orderBy: { createdAt: 'asc' }
			});
			expect(audits.map((a) => a.action)).toEqual(
				expect.arrayContaining(['LOCATION_QUICK_QR_ISSUED', 'LOCATION_QUICK_QR_ROTATED'])
			);

			// 5. GET /api/v1/locations tidak boleh membocorkan quickReportToken ke BORROWER maupun OFFICER
			const locListUrl = new URL('http://itam.internal/api/v1/locations?onlyActive=true');
			for (const nonAdmin of [borrowerActor, officerActor]) {
				const resList = await locationsGetHandler({
					url: locListUrl,
					request: new Request(locListUrl.toString()),
					locals: {
						requestId: `req-loc-list-${randomUUID()}`,
						user: makeLocalsUser(nonAdmin),
						sessionId: null
					},
					getClientAddress: () => '127.0.0.1'
				} as never);
				expect(resList.status).toBe(200);
				const rawText = await resList.text();
				expect(rawText).not.toContain(rotatedJson.quickReportToken);
				expect(rawText).not.toContain('"quickReportToken"');
			}

			// Sedangkan ADMIN pada GET /api/v1/locations menerima indikator hasQuickQr: true
			const resAdminList = await locationsGetHandler({
				url: locListUrl,
				request: new Request(locListUrl.toString()),
				locals: {
					requestId: `req-loc-admin-${randomUUID()}`,
					user: makeLocalsUser(adminActor),
					sessionId: null
				},
				getClientAddress: () => '127.0.0.1'
			} as never);
			expect(resAdminList.status).toBe(200);
			const adminListJson = await resAdminList.json();
			const targetRow = adminListJson.items.find((x: { id: string }) => x.id === locationId);
			expect(targetRow?.hasQuickQr).toBe(true);
		});
	});

	describe('2. Banner Gangguan Massal & Log Downtime ISP/Server (OutageAnnouncement + Deny-by-Default rootCauseNote)', () => {
		it('hanya mengizinkan ADMIN mengelola outage, menyembunyikan rootCauseNote dari /api/v1/outages/active untuk semua peran/publik, serta menghitung downtimeMinutes otomatis saat RESOLVED + AuditLog', async () => {
			const ROOT_CAUSE_SENTINEL = `RAHASIA_SLA_VENDOR_BIZNET_FO_PUTUS_${randomUUID()}`;
			const startedAt = new Date(Date.now() - 90 * 60_000); // mulai 90 menit lalu

			const callCreateOutage = async (actor: PolicyUser | null, body: Record<string, unknown>) => {
				const u = new URL('http://itam.internal/api/v1/outages');
				return outagesPostHandler({
					url: u,
					request: new Request(u.toString(), {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(body)
					}),
					locals: {
						requestId: `req-out-c-${randomUUID()}`,
						user: makeLocalsUser(actor),
						sessionId: null
					},
					getClientAddress: () => '127.0.0.1'
				} as never);
			};

			const callPatchOutage = async (
				actor: PolicyUser | null,
				id: string,
				body: Record<string, unknown>
			) => {
				const u = new URL(`http://itam.internal/api/v1/outages/${id}`);
				return outagePatchHandler({
					url: u,
					request: new Request(u.toString(), {
						method: 'PATCH',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(body)
					}),
					params: { id },
					locals: {
						requestId: `req-out-p-${randomUUID()}`,
						user: makeLocalsUser(actor),
						sessionId: null
					},
					getClientAddress: () => '127.0.0.1'
				} as never);
			};

			const callActiveOutages = async (actor: PolicyUser | null) => {
				const u = new URL('http://itam.internal/api/v1/outages/active');
				return activeOutagesGetHandler({
					url: u,
					request: new Request(u.toString()),
					locals: {
						requestId: `req-out-a-${randomUUID()}`,
						user: makeLocalsUser(actor),
						sessionId: null
					},
					getClientAddress: () => '127.0.0.1'
				} as never);
			};

			// 1. Publik (401), BORROWER (403), dan OFFICER (403) ditolak membuat OutageAnnouncement
			const samplePayload = {
				title: 'Gangguan Koneksi Internet Gedung A',
				message: 'Link fiber optik ISP utama terputus, sedang memakai jalur backup 50 Mbps.',
				serviceName: 'Internet ISP Utama',
				vendorName: 'ISP FiberNet Nusantara',
				severity: 'MAJOR_OUTAGE',
				showBanner: true,
				startedAt: startedAt.toISOString(),
				rootCauseNote: `Tiket NOC #99812: ${ROOT_CAUSE_SENTINEL}`
			};
			expect((await callCreateOutage(null, samplePayload)).status).toBe(401);
			expect((await callCreateOutage(borrowerActor, samplePayload)).status).toBe(403);
			expect((await callCreateOutage(officerActor, samplePayload)).status).toBe(403);

			// 2. ADMIN membuat OutageAnnouncement aktif
			const resCreate = await callCreateOutage(adminActor, samplePayload);
			expect(resCreate.status).toBe(201);
			const createdOutage = (await resCreate.json()).outage;
			const outageId: string = createdOutage.id;
			expect(createdOutage.status).toBe('ACTIVE');
			expect(createdOutage.showBanner).toBe(true);

			// 3. GET /api/v1/outages/active dapat diakses publik, BORROWER, OFFICER, ADMIN,
			//    DAN TIDAK BOLEH membocorkan rootCauseNote kepada siapa pun!
			for (const viewer of [null, borrowerActor, officerActor, adminActor]) {
				const resActive = await callActiveOutages(viewer);
				expect(resActive.status).toBe(200);
				const rawText = await resActive.text();
				expect(rawText).not.toContain(ROOT_CAUSE_SENTINEL);
				expect(rawText).not.toContain('"rootCauseNote"');
				const parsed = JSON.parse(rawText);
				expect(parsed.items.some((o: { id: string }) => o.id === outageId)).toBe(true);
			}

			// 4. GET /api/v1/outages (riwayat downtime lengkap) menolak publik (401) & BORROWER (403), mengizinkan OFFICER & ADMIN
			const listUrl = new URL('http://itam.internal/api/v1/outages');
			expect(
				(
					await outagesGetHandler({
						url: listUrl,
						request: new Request(listUrl.toString()),
						locals: { requestId: 'req-ol-1', user: null, sessionId: null },
						getClientAddress: () => '127.0.0.1'
					} as never)
				).status
			).toBe(401);
			expect(
				(
					await outagesGetHandler({
						url: listUrl,
						request: new Request(listUrl.toString()),
						locals: {
							requestId: 'req-ol-2',
							user: makeLocalsUser(borrowerActor),
							sessionId: null
						},
						getClientAddress: () => '127.0.0.1'
					} as never)
				).status
			).toBe(403);
			expect(
				(
					await outagesGetHandler({
						url: listUrl,
						request: new Request(listUrl.toString()),
						locals: {
							requestId: 'req-ol-3',
							user: makeLocalsUser(officerActor),
							sessionId: null
						},
						getClientAddress: () => '127.0.0.1'
					} as never)
				).status
			).toBe(200);

			// 5. Non-Admin ditolak PATCH (403); saat Admin mematikan showBanner=false, banner hilang dari /outages/active
			expect((await callPatchOutage(officerActor, outageId, { showBanner: false })).status).toBe(
				403
			);

			const resHideBanner = await callPatchOutage(adminActor, outageId, { showBanner: false });
			expect(resHideBanner.status).toBe(200);
			const activeAfterHide = await (await callActiveOutages(null)).json();
			expect(activeAfterHide.items.some((o: { id: string }) => o.id === outageId)).toBe(false);

			// 6. Admin menyelesaikan gangguan (RESOLVED) pada startedAt + 125 menit -> downtimeMinutes = 125 akurat + AuditLog
			const resolvedAt = new Date(startedAt.getTime() + 125 * 60_000);
			const resResolve = await callPatchOutage(adminActor, outageId, {
				status: 'RESOLVED',
				resolvedAt: resolvedAt.toISOString(),
				rootCauseNote: `Selesai splicing core FO km 4.2 (${ROOT_CAUSE_SENTINEL})`
			});
			expect(resResolve.status).toBe(200);
			const resolvedOutage = (await resResolve.json()).outage;
			expect(resolvedOutage.status).toBe('RESOLVED');
			expect(resolvedOutage.downtimeMinutes).toBe(125);
			expect(resolvedOutage.resolvedById).toBe(adminActor.id);

			const outageAudits = await prisma.auditLog.findMany({
				where: { entityType: 'OutageAnnouncement', entityId: outageId }
			});
			expect(outageAudits.map((a) => a.action)).toEqual(
				expect.arrayContaining([
					'OUTAGE_ANNOUNCEMENT_CREATED',
					'OUTAGE_ANNOUNCEMENT_UPDATED',
					'OUTAGE_ANNOUNCEMENT_RESOLVED'
				])
			);
		});
	});

	describe('3. Endpoint Publik Ber-Rate-Limit /api/v1/quick-report/[token] (QR Ruangan & Aset, Rotasi 404 Identik, Foto JPEG, Alert IT, Anti-Leak & 429)', () => {
		const createdGuestImageKeys: string[] = [];

		afterAll(async () => {
			for (const key of createdGuestImageKeys) {
				await deletePrivateEvidenceFile(key);
			}
		});

		function buildValidJpegBuffer(byteLength = 2048): Buffer {
			const header = Buffer.from([
				0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00
			]);
			const footer = Buffer.from([0xff, 0xd9]);
			const bodyLen = Math.max(0, byteLength - header.length - footer.length);
			return Buffer.concat([header, Buffer.alloc(bodyLen, 0x55), footer]);
		}

		it('menerima token QR Ruangan & Asset.qrToken untuk membuat tiket QUICK_QR + foto JPEG + alert IT tanpa sesi login, menyamakan 404 token asing & dirotasi, menyembunyikan data internal/rootCauseNote, dan menahan banjir request dengan 429 RATE_LIMITED', async () => {
			resetPublicRateLimitForTest();
			const suffix = randomUUID().slice(0, 6);
			const PRIVATE_ROOT_CAUSE = `INTERNAL_ISP_ROOT_CAUSE_QR_${randomUUID()}`;

			// Siapkan kategori tiket, kategori aset, aset ber-qrToken, dan outage aktif dengan rootCauseNote rahasia
			const { category: ticketCat } = await createTicketCategory(adminActor, {
				name: `AV & Proyektor QR ${suffix}`,
				defaultType: 'INCIDENT',
				responseSlaMinutes: 30,
				resolveSlaMinutes: 180,
				isActive: true
			});

			const assetCat = await prisma.category.create({
				data: { name: `Perangkat Rapat QR ${suffix}`, requiresApproval: false }
			});
			const { asset: roomProjector } = await createAsset(adminActor, {
				name: `Proyektor Epson Ruang Meeting ${suffix}`,
				categoryId: assetCat.id,
				homeLocationId: locationId,
				serialNumber: `SN-SECRET-${suffix}`
			});
			const assetDb = await prisma.asset.findUniqueOrThrow({ where: { id: roomProjector.id } });

			// Buat 1 outage aktif ber-showBanner=true dengan rootCauseNote internal
			const activeOutage = await prisma.outageAnnouncement.create({
				data: {
					title: 'Gangguan WiFi Tamu Lantai 3',
					message: 'Controller WiFi sedang direstart, estimasi pulih 15 menit.',
					serviceName: 'WiFi Kantor',
					severity: 'DEGRADED',
					status: 'ACTIVE',
					showBanner: true,
					rootCauseNote: PRIVATE_ROOT_CAUSE,
					createdById: adminActor.id
				}
			});

			// Terbitkan QR Ruangan baru
			const qrIssueUrl = new URL(`http://itam.internal/api/v1/locations/${locationId}/quick-qr`);
			const issueRes = await locationQuickQrPostHandler({
				url: qrIssueUrl,
				request: new Request(qrIssueUrl.toString(), { method: 'POST' }),
				params: { id: locationId },
				locals: { requestId: 'req-qqr-3a', user: makeLocalsUser(adminActor), sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			const roomToken1: string = (await issueRes.json()).quickReportToken;

			const callQuickGet = async (token: string, ip = '203.0.113.10') => {
				const u = new URL(`http://itam.internal/api/v1/quick-report/${encodeURIComponent(token)}`);
				return quickReportGetHandler({
					url: u,
					request: new Request(u.toString()),
					params: { token },
					locals: { requestId: `req-qg-${randomUUID()}`, user: null, sessionId: null },
					getClientAddress: () => ip
				} as never);
			};

			const callQuickPostJson = async (
				token: string,
				body: Record<string, unknown>,
				ip = '203.0.113.10'
			) => {
				const u = new URL(`http://itam.internal/api/v1/quick-report/${encodeURIComponent(token)}`);
				return quickReportPostHandler({
					url: u,
					request: new Request(u.toString(), {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(body)
					}),
					params: { token },
					locals: { requestId: `req-qp-${randomUUID()}`, user: null, sessionId: null },
					getClientAddress: () => ip
				} as never);
			};

			// 1. GET dengan token QR Ruangan yang sah: tanpa login, tanpa kebocoran UUID lokasi, koordinat, qrToken, atau rootCauseNote
			const resRoomGet = await callQuickGet(roomToken1);
			expect(resRoomGet.status).toBe(200);
			expect(resRoomGet.headers.get('set-cookie')).toBeNull();
			const rawRoomGet = await resRoomGet.text();
			expect(rawRoomGet).not.toContain(PRIVATE_ROOT_CAUSE);
			expect(rawRoomGet).not.toContain('"rootCauseNote"');
			expect(rawRoomGet).not.toContain(locationId);
			expect(rawRoomGet).not.toContain(roomToken1);
			expect(rawRoomGet).not.toContain('"latitude"');
			expect(rawRoomGet).not.toContain('"longitude"');
			expect(rawRoomGet).not.toContain('"quickReportToken"');

			const roomGetJson = JSON.parse(rawRoomGet);
			expect(roomGetJson.target.kind).toBe('LOCATION');
			expect(roomGetJson.categories.some((c: { id: string }) => c.id === ticketCat.id)).toBe(true);
			expect(roomGetJson.outages.some((o: { id: string }) => o.id === activeOutage.id)).toBe(true);

			// 2. Validasi Zod: POST tanpa guestReporterNik DAN tanpa guestReporterContact wajib ditolak 400
			const resMissingIdentity = await callQuickPostJson(roomToken1, {
				guestReporterName: 'Budi Staf Marketing',
				categoryId: ticketCat.id,
				title: 'AC atau TV ruang rapat mati',
				description: 'Layar TV HDMI tidak menyala sama sekali.'
			});
			expect(resMissingIdentity.status).toBe(400);

			// 3. POST dengan token QR Ruangan yang sah -> membuat SupportTicket source=QUICK_QR + AuditLog + Alert Telegram/WA, tanpa sesi/cookie!
			const resRoomPost = await callQuickPostJson(roomToken1, {
				guestReporterName: 'Rina Divisi HRD',
				guestReporterContact: '081298765432',
				categoryId: ticketCat.id,
				title: 'Kabel HDMI meja rapat putus konektornya',
				description: 'Pin konektor HDMI bengkok sehingga laptop tidak terdeteksi ke TV.'
			});
			expect(resRoomPost.status).toBe(201);
			expect(resRoomPost.headers.get('set-cookie')).toBeNull();
			const roomPostRaw = await resRoomPost.text();
			expect(roomPostRaw).not.toContain('accessToken');
			expect(roomPostRaw).not.toContain('refreshToken');
			const roomCreatedTicket = JSON.parse(roomPostRaw).ticket;
			expect(roomCreatedTicket.code).toMatch(/^TKT-\d{6}-\d{4}$/);

			const dbRoomTicket = await prisma.supportTicket.findUniqueOrThrow({
				where: { code: roomCreatedTicket.code }
			});
			expect(dbRoomTicket.source).toBe('QUICK_QR');
			expect(dbRoomTicket.requesterId).toBeNull();
			expect(dbRoomTicket.locationId).toBe(locationId);
			expect(dbRoomTicket.guestReporterName).toBe('Rina Divisi HRD');
			expect(dbRoomTicket.guestReporterContact).toBe('081298765432');

			const quickNotifs = await prisma.notificationDelivery.findMany({
				where: {
					eventType: 'TICKET_QUICK_QR_CREATED',
					dedupeKey: { contains: dbRoomTicket.id }
				}
			});
			expect(quickNotifs.length).toBeGreaterThanOrEqual(1);

			// 4. Token tidak dikenal vs Token lama setelah dirotasi -> keduanya menghasilkan 404 dengan kode & pesan IDENTIK
			const resUnknownToken = await callQuickGet(`token-tidak-pernah-ada-${randomUUID()}`);
			expect(resUnknownToken.status).toBe(404);
			const unknownErrJson = await resUnknownToken.json();

			// Rotasi QR Ruangan
			const rotateRes = await locationQuickQrPostHandler({
				url: qrIssueUrl,
				request: new Request(qrIssueUrl.toString(), { method: 'POST' }),
				params: { id: locationId },
				locals: { requestId: 'req-qqr-3b', user: makeLocalsUser(adminActor), sessionId: null },
				getClientAddress: () => '127.0.0.1'
			} as never);
			const roomToken2: string = (await rotateRes.json()).quickReportToken;
			expect(roomToken2).not.toBe(roomToken1);

			// Token lama (roomToken1) langsung batal di GET maupun POST dengan pesan 404 identik
			const resOldTokenGet = await callQuickGet(roomToken1);
			expect(resOldTokenGet.status).toBe(404);
			const oldTokenErrJson = await resOldTokenGet.json();
			expect(oldTokenErrJson.error.code).toBe('NOT_FOUND');
			expect(oldTokenErrJson.error.message).toBe(unknownErrJson.error.message);

			const resOldTokenPost = await callQuickPostJson(roomToken1, {
				guestReporterName: 'Tamu Token Lama',
				guestReporterNik: 'EMP-901',
				categoryId: ticketCat.id,
				title: 'Tes token lama yang sudah dirotasi',
				description: 'Harus ditolak 404.'
			});
			expect(resOldTokenPost.status).toBe(404);

			// Sedangkan token baru (roomToken2) langsung berlaku
			expect((await callQuickGet(roomToken2)).status).toBe(200);

			// 5. Scan Asset.qrToken pada GET & POST multipart/form-data dengan foto JPEG kamera (serta penolakan > 5 MB = 413)
			const resAssetGet = await callQuickGet(assetDb.qrToken, '203.0.113.20');
			expect(resAssetGet.status).toBe(200);
			const rawAssetGet = await resAssetGet.text();
			expect(rawAssetGet).not.toContain(assetDb.id);
			expect(rawAssetGet).not.toContain(assetDb.qrToken);
			expect(rawAssetGet).not.toContain(`SN-SECRET-${suffix}`);
			const assetGetJson = JSON.parse(rawAssetGet);
			expect(assetGetJson.target.kind).toBe('ASSET');
			expect(assetGetJson.target.assetCode).toBe(assetDb.code);

			// Uji penolakan foto > 5 MB (413)
			const oversizeForm = new FormData();
			oversizeForm.set('guestReporterName', 'Andi Operasional');
			oversizeForm.set('guestReporterNik', 'NIK-4455');
			oversizeForm.set('categoryId', ticketCat.id);
			oversizeForm.set('title', 'Lampu proyektor berkedip merah');
			oversizeForm.set('description', 'Indikator lamp temp menyala merah setelah 10 menit.');
			const oversizeBlob = new File([new Uint8Array(MAX_EVIDENCE_BYTES + 1024)], 'oversize.jpg', {
				type: 'image/jpeg'
			});
			oversizeForm.set('file', oversizeBlob, 'oversize.jpg');

			const assetPostUrl = new URL(
				`http://itam.internal/api/v1/quick-report/${encodeURIComponent(assetDb.qrToken)}`
			);
			const resOversize = await quickReportPostHandler({
				url: assetPostUrl,
				request: new Request(assetPostUrl.toString(), { method: 'POST', body: oversizeForm }),
				params: { token: assetDb.qrToken },
				locals: { requestId: 'req-qp-over', user: null, sessionId: null },
				getClientAddress: () => '203.0.113.21'
			} as never);
			expect(resOversize.status).toBe(413);

			// Uji unggah foto JPEG kamera valid <= 5 MB pada Asset.qrToken
			const validJpeg = buildValidJpegBuffer(4096);
			const validForm = new FormData();
			validForm.set('guestReporterName', 'Andi Operasional');
			validForm.set('guestReporterNik', 'NIK-4455');
			validForm.set('categoryId', ticketCat.id);
			validForm.set('title', 'Lampu proyektor berkedip merah');
			validForm.set('description', 'Indikator lamp temp menyala merah setelah 10 menit.');
			validForm.set(
				'file',
				new File([new Uint8Array(validJpeg)], 'camera.jpg', { type: 'image/jpeg' }),
				'camera.jpg'
			);

			const resAssetPost = await quickReportPostHandler({
				url: assetPostUrl,
				request: new Request(assetPostUrl.toString(), { method: 'POST', body: validForm }),
				params: { token: assetDb.qrToken },
				locals: { requestId: 'req-qp-asset', user: null, sessionId: null },
				getClientAddress: () => '203.0.113.22'
			} as never);
			expect(resAssetPost.status).toBe(201);
			const assetTicketCode: string = (await resAssetPost.json()).ticket.code;

			const dbAssetTicket = await prisma.supportTicket.findUniqueOrThrow({
				where: { code: assetTicketCode },
				include: { evidences: { include: { evidence: true } } }
			});
			expect(dbAssetTicket.source).toBe('QUICK_QR');
			expect(dbAssetTicket.assetId).toBe(assetDb.id);
			expect(dbAssetTicket.locationId).toBe(locationId);
			expect(dbAssetTicket.evidences).toHaveLength(1);
			expect(dbAssetTicket.evidences[0].evidence.userId).toBeNull();
			expect(dbAssetTicket.evidences[0].evidence.purpose).toBe('TICKET');
			createdGuestImageKeys.push(dbAssetTicket.evidences[0].evidence.imageKey);

			// 6. Banjir request dari satu IP ditahan dengan 429 RATE_LIMITED (baik POST maupun GET)
			const floodPostIp = '198.51.100.77';
			let lastPostStatus = 0;
			for (let i = 0; i < QUICK_REPORT_POST_MAX_PER_IP_TOKEN + 1; i++) {
				const r = await callQuickPostJson(
					roomToken2,
					{
						guestReporterName: `Pelapor Flood ${i}`,
						guestReporterNik: `NIK-${i}`,
						categoryId: ticketCat.id,
						title: `Tes flood laporan ke-${i}`,
						description: 'Pengujian pembatasan laju (rate limit) endpoint publik.'
					},
					floodPostIp
				);
				lastPostStatus = r.status;
				if (i === QUICK_REPORT_POST_MAX_PER_IP_TOKEN) {
					expect(r.status).toBe(429);
					const errJson = await r.json();
					expect(errJson.error.code).toBe('RATE_LIMITED');
				}
			}
			expect(lastPostStatus).toBe(429);

			const floodGetIp = '198.51.100.88';
			let lastGetStatus = 0;
			for (let i = 0; i < QUICK_REPORT_GET_MAX_PER_IP + 1; i++) {
				const r = await callQuickGet(roomToken2, floodGetIp);
				lastGetStatus = r.status;
			}
			expect(lastGetStatus).toBe(429);
		});
	});

	describe('4. Integrasi Layar Publik /lapor/[token], /admin/outages, Tombol QR di /admin/locations, & Banner Gangguan Global', () => {
		it('menyediakan layar /lapor/[token] & /admin/outages, tombol Terbitkan/Rotasi QR di /admin/locations, serta memasang banner gangguan aktif di /admin/+layout.svelte dan SPA murni /m/+layout.svelte', () => {
			const rootDir = process.cwd();

			const laporPagePath = path.join(rootDir, 'src/routes/lapor/[token]/+page.svelte');
			const adminOutagesPath = path.join(rootDir, 'src/routes/admin/outages/+page.svelte');
			const adminLocationsPath = path.join(rootDir, 'src/routes/admin/locations/+page.svelte');
			const adminLayoutPath = path.join(rootDir, 'src/routes/admin/+layout.svelte');
			const mobileLayoutPath = path.join(rootDir, 'src/routes/m/+layout.svelte');

			expect(fs.existsSync(laporPagePath)).toBe(true);
			expect(fs.existsSync(adminOutagesPath)).toBe(true);

			const laporContent = fs.readFileSync(laporPagePath, 'utf8');
			expect(laporContent).toContain('/api/v1/quick-report/');
			expect(laporContent.replace(/\s+/g, ' ').toLowerCase()).toContain('tidak perlu lapor ulang');

			const locationsContent = fs.readFileSync(adminLocationsPath, 'utf8');
			expect(locationsContent).toContain('/quick-qr');
			expect(locationsContent).toContain('Terbitkan / Rotasi QR Lapor Cepat');

			const adminLayoutContent = fs.readFileSync(adminLayoutPath, 'utf8');
			expect(adminLayoutContent).toContain('/admin/outages');
			expect(adminLayoutContent).toContain('/api/v1/outages/active');

			const mobileLayoutContent = fs.readFileSync(mobileLayoutPath, 'utf8');
			expect(mobileLayoutContent).toContain('/api/v1/outages/active');
			expect(mobileLayoutContent).toContain('mobileApi');
			expect(/(?<![.\w])fetch\s*\(/.test(mobileLayoutContent)).toBe(false);
		});
	});
});
