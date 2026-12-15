import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { prisma } from '../src/lib/server/db';
import { hashPassword } from '../src/lib/server/auth/password';
import type { PolicyUser } from '../src/lib/server/policy';
import { GET as locationsGetHandler } from '../src/routes/api/v1/locations/+server';
import { POST as locationQuickQrPostHandler } from '../src/routes/api/v1/locations/[id]/quick-qr/+server';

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
});
