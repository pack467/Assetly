import { randomUUID } from 'node:crypto';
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
});
