import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { prisma } from '../src/lib/server/db';
import {
	mapAssetDetailResponseDto,
	mapAssetListResponseDto,
	mapAssetScanResponseDto,
	mapEvidenceResponseDto,
	mapHandoverListResponseDto,
	mapLoanListResponseDto,
	mapSupportTicketRecordDto,
	mapSyncBatchResponseDto
} from '../src/lib/server/dto';
import {
	lockAccountKeys,
	lockAssetSecret,
	lockContracts,
	lockCustodies,
	lockEvidences,
	trackAssetRowLockInTest
} from '../src/lib/server/locks';
import { can, type PolicyUser } from '../src/lib/server/policy';
import {
	runEvidenceRetentionJob,
	runOverdueEscalationJob,
	runPeriodicMaintenanceJob
} from '../src/lib/server/jobs';
import {
	changeAssetSpecialStatus,
	createAsset,
	getAssetDetail,
	getAssetScanInfo,
	listAssets
} from '../src/lib/server/services/assetService';
import { patchProfile } from '../src/lib/server/services/cmdbService';
import {
	declareCustodyLost,
	downloadCustodyDocumentPdf,
	getAssetAssignmentDetail,
	handoffCustodyServiceOut,
	issueAssetAssignment,
	listAssetAssignments,
	returnAssetAssignment
} from '../src/lib/server/services/custodyService';
import {
	getEmployeeDetail,
	listEmployees,
	updateEmployeeProfile
} from '../src/lib/server/services/employeeService';
import { uploadEvidence } from '../src/lib/server/services/evidenceService';
import { listHandovers } from '../src/lib/server/services/handoverService';
import {
	approveLoan,
	createLoan,
	getDashboardSummary
} from '../src/lib/server/services/loanService';
import {
	completeMaintenanceTicket,
	createMaintenanceTicket,
	startMaintenanceTicket
} from '../src/lib/server/services/maintenanceService';
import { buildReportDataset } from '../src/lib/server/services/reportService';
import { getActiveOutstandingLoanItems } from '../src/lib/server/services/shiftService';
import {
	createSupportTicket,
	createTicketCategory,
	listTicketCategories
} from '../src/lib/server/services/supportTicketService';
import { processSyncBatch } from '../src/lib/server/services/syncService';
import { updateUser } from '../src/lib/server/services/userService';
import { deletePrivateEvidenceFile } from '../src/lib/server/storage';
import { AppError, toErrorResponse } from '../src/lib/shared/errors';
import { GET as meGet } from '../src/routes/api/v1/auth/me/+server';
import {
	GET as assignmentsGet,
	POST as assignmentsPost
} from '../src/routes/api/v1/asset-assignments/+server';
import { GET as assignmentDetailGet } from '../src/routes/api/v1/asset-assignments/[id]/+server';
import { POST as assignmentLostPost } from '../src/routes/api/v1/asset-assignments/[id]/lost/+server';
import { POST as assignmentReturnPost } from '../src/routes/api/v1/asset-assignments/[id]/return/+server';
import { POST as assignmentServiceOutPost } from '../src/routes/api/v1/asset-assignments/[id]/service-out/+server';
import { GET as bastPdfGet } from '../src/routes/api/v1/custody-documents/[id]/pdf/+server';
import { GET as employeesGet } from '../src/routes/api/v1/employees/+server';
import {
	GET as employeeDetailGet,
	PATCH as employeePatch
} from '../src/routes/api/v1/employees/[id]/+server';
import { POST as evidenceUploadPost } from '../src/routes/api/v1/evidence/+server';
import { GET as evidenceDetailGet } from '../src/routes/api/v1/evidence/[id]/+server';
import { GET as evidenceFileGet } from '../src/routes/api/v1/evidence/[id]/file/+server';

const isolated = vi.hoisted(() => {
	const schema = 'custody_2c1_' + crypto.randomUUID().replaceAll('-', '');
	const url = new URL(process.env.DATABASE_URL!);
	url.searchParams.set('schema', schema);
	return { schema, url: url.toString() };
});

vi.mock('../src/lib/server/db', async () => {
	const { PrismaClient: Client } = await import('@prisma/client');
	return { prisma: new Client({ datasourceUrl: isolated.url, log: [] }) };
});

// Minimal valid JPEG buffer (SOI + APP0 + EOI)
const VALID_JPEG = Buffer.from([
	0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
	0x00, 0x01, 0x00, 0x00, 0xff, 0xd9
]);

const adminA: PolicyUser = {
	id: '11111111-1111-4111-8111-111111111111',
	role: 'ADMIN',
	isActive: true
};
const adminB: PolicyUser = {
	id: '99999999-9999-4999-8999-999999999999',
	role: 'ADMIN',
	isActive: true
};
const officer: PolicyUser = {
	id: '22222222-2222-4222-8222-222222222222',
	role: 'OFFICER',
	isActive: true
};
const borrower: PolicyUser = {
	id: '33333333-3333-4333-8333-333333333333',
	role: 'BORROWER',
	isActive: true
};
const legacyBorrower: PolicyUser = {
	id: '44444444-4444-4444-8444-444444444444',
	role: 'BORROWER',
	isActive: true
};

let deptActiveId = '';
let deptInactiveId = '';
let locationId = '';
let categoryNormalId = '';
let categoryApprovalId = '';
let secondConn: PrismaClient;
const createdImageKeys: string[] = [];

function makeEvent(params: {
	user?: PolicyUser | null;
	id?: string;
	method?: string;
	body?: unknown;
	path?: string;
}) {
	const url = new URL(params.path ?? 'https://test.invalid/api/v1/test', 'https://test.invalid');
	const localsUser = params.user
		? {
				id: params.user.id,
				name: `User-${params.user.role}`,
				email: `${params.user.id}@itam.test`,
				role: params.user.role,
				isActive: params.user.isActive !== false
			}
		: null;
	return {
		params: { id: params.id ?? '' },
		locals: { user: localsUser, sessionId: null, requestId: randomUUID() },
		url,
		getClientAddress: () => '127.0.0.1',
		request: new Request(url.toString(), {
			method: params.method ?? (params.body !== undefined ? 'POST' : 'GET'),
			headers: params.body !== undefined ? { 'content-type': 'application/json' } : {},
			body: params.body !== undefined ? JSON.stringify(params.body) : undefined
		})
	} as never;
}

async function mintCameraEvidence(
	actor: PolicyUser,
	purpose:
		| 'CHECKOUT'
		| 'RETURN'
		| 'DAMAGE'
		| 'CUSTODY_ISSUE'
		| 'CUSTODY_RETURN'
		| 'CUSTODY_SERVICE_IN'
		| 'CUSTODY_SERVICE_OUT'
		| 'CUSTODY_DAMAGE',
	extraMeta: Partial<{ clientEvidenceKey: string; isMockLocation: boolean }> = {}
) {
	const res = await uploadEvidence(actor, {
		fileBuffer: Buffer.concat([
			VALID_JPEG.subarray(0, -2),
			Buffer.from(randomUUID()),
			Buffer.from([0xff, 0xd9])
		]),
		meta: {
			purpose,
			captureSource: 'CAMERA',
			takenAtDevice: new Date().toISOString(),
			uploadedAtDevice: new Date().toISOString(),
			gpsAvailable: false,
			locationId,
			isMockLocation: extraMeta.isMockLocation ?? false,
			clientEvidenceKey: extraMeta.clientEvidenceKey ?? randomUUID(),
			mimeType: 'image/jpeg'
		}
	});
	createdImageKeys.push(res.evidence.imageKey);
	return res;
}

async function createTestAsset(
	options: {
		requiresApproval?: boolean;
		accessories?: Array<{ name: string; quantity: number }>;
		maintenanceIntervalDays?: number;
	} = {}
) {
	let catId = options.requiresApproval ? categoryApprovalId : categoryNormalId;
	if (options.maintenanceIntervalDays) {
		const periodicCat = await prisma.category.create({
			data: {
				name: 'Periodic-' + randomUUID(),
				requiresApproval: false,
				maintenanceIntervalDays: options.maintenanceIntervalDays
			}
		});
		catId = periodicCat.id;
	}
	const { asset } = await createAsset(adminA, {
		name: 'ThinkPad-' + randomUUID().slice(0, 8),
		categoryId: catId,
		serialNumber: 'SN-' + randomUUID(),
		homeLocationId: locationId,
		accessories: options.accessories ?? [
			{ name: 'Charger USB-C 65W', quantity: 1 },
			{ name: 'Kabel LAN Patch', quantity: 2 }
		]
	});
	return asset as {
		id: string;
		code: string;
		name: string;
		serialNumber: string;
		qrToken: string;
		version: number;
		status: string;
	};
}

async function extractPdfText(
	res: Response
): Promise<{ raw: string; decoded: string; pageCount: number }> {
	expect(res.status).toBe(200);
	expect(res.headers.get('content-type')).toBe('application/pdf');
	expect(res.headers.get('cache-control')).toBe('private, no-store');
	const buf = Buffer.from(await res.arrayBuffer());
	const raw = buf.toString('latin1');
	expect(raw.startsWith('%PDF-')).toBe(true);
	expect(raw).toContain('/MediaBox [0 0 595.28 841.89]');
	const pageCount = (raw.match(/\/Type \/Page\b/g) ?? []).length;
	const decoded = Array.from(raw.matchAll(/<([0-9a-fA-F]+)>/g), (m) =>
		Buffer.from(m[1], 'hex').toString('latin1')
	).join('');
	return { raw, decoded, pageCount };
}

beforeAll(async () => {
	execSync(
		process.platform === 'win32' ? 'npx.cmd prisma migrate deploy' : 'npx prisma migrate deploy',
		{ env: { ...process.env, DATABASE_URL: isolated.url }, stdio: 'pipe' }
	);
	secondConn = new PrismaClient({ datasourceUrl: isolated.url, log: [] });

	const [row] = await prisma.$queryRaw<{ name: string }[]>`SELECT current_schema() AS name`;
	expect(row.name).toBe(isolated.schema);

	const [deptActive, deptInactive, loc, catNormal, catApproval] = await Promise.all([
		prisma.department.create({
			data: { code: 'OPS', name: 'Operasional Utama', isActive: true }
		}),
		prisma.department.create({
			data: { code: 'OLD', name: 'Departemen Nonaktif', isActive: false }
		}),
		prisma.location.create({
			data: {
				name: 'Kantor Pusat Lt 3',
				latitude: -6.2,
				longitude: 106.816,
				radiusM: 150,
				isActive: true
			}
		}),
		prisma.category.create({
			data: { name: 'Laptop Kerja', requiresApproval: false }
		}),
		prisma.category.create({
			data: { name: 'Workstation Khusus', requiresApproval: true }
		})
	]);

	deptActiveId = deptActive.id;
	deptInactiveId = deptInactive.id;
	locationId = loc.id;
	categoryNormalId = catNormal.id;
	categoryApprovalId = catApproval.id;

	await prisma.user.createMany({
		data: [
			{
				id: adminA.id,
				name: 'Admin Satu',
				email: 'admin1@itam.test',
				passwordHash: 'hash',
				role: 'ADMIN',
				isActive: true,
				mfaSecret: 'JBSWY3DPEHPK3PXP',
				departmentId: deptActiveId,
				employeeCode: 'ADM-001',
				jobTitle: 'IT Manager'
			},
			{
				id: adminB.id,
				name: 'Admin Dua',
				email: 'admin2@itam.test',
				passwordHash: 'hash',
				role: 'ADMIN',
				isActive: true,
				mfaSecret: 'JBSWY3DPEHPK3PXP',
				departmentId: deptActiveId,
				employeeCode: 'ADM-002',
				jobTitle: 'IT Infrastructure Lead'
			},
			{
				id: officer.id,
				name: 'Petugas IT',
				email: 'officer@itam.test',
				passwordHash: 'hash',
				role: 'OFFICER',
				isActive: true,
				departmentId: deptActiveId
			},
			{
				id: borrower.id,
				name: 'Siti Karyawan',
				email: 'siti@itam.test',
				passwordHash: 'hash',
				role: 'BORROWER',
				isActive: true,
				departmentId: deptActiveId,
				employeeCode: '001428',
				jobTitle: 'Analis Keuangan'
			},
			{
				id: legacyBorrower.id,
				name: 'Akun Lama Tanpa Profil',
				email: 'legacy@itam.test',
				passwordHash: 'hash',
				role: 'BORROWER',
				isActive: true
			}
		]
	});
}, 60000);

afterEach(() => {
	vi.unstubAllEnvs();
});

afterAll(async () => {
	for (const key of createdImageKeys) {
		await deletePrivateEvidenceFile(key);
	}
	await secondConn?.$disconnect();
	if (/^custody_2c1_[0-9a-f]{32}$/.test(isolated.schema)) {
		await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${isolated.schema}" CASCADE`);
	}
	await prisma.$disconnect();
});

describe('Milestone 2C-1 — Profil Karyawan, Custody AssetAssignment, Bukti 2-Fase & PDF BAST', () => {
	it('menjaga urutan hierarki lock L3 baru (36 -> 37 -> 38 -> 39 -> 40 -> 50) dan bebas deadlock multi-user dua arah', async () => {
		await prisma.$transaction(async (tx) => {
			await lockAssetSecret(tx, 'a');
			await lockCustodies(tx, ['z', 'a', 'a']);
			await lockAccountKeys(tx, ['mail:b', 'mail:a']);
			await lockContracts(tx, ['c2', 'c1']);
			await lockEvidences(tx, ['e1']);
			trackAssetRowLockInTest(tx, 'a');
		});

		await expect(
			prisma.$transaction(async (tx) => {
				await lockAccountKeys(tx, ['mail:a']);
				await lockCustodies(tx, ['asset-1']);
			})
		).rejects.toThrow(/Pelanggaran urutan/);

		await expect(
			prisma.$transaction(async (tx) => {
				await lockCustodies(tx, ['asset-1']);
				await lockAssetSecret(tx, 'asset-1');
			})
		).rejects.toThrow(/Pelanggaran urutan/);

		// Uji multi-user [actor.id, employeeId] dua arah paralel bebas deadlock (adminA -> adminB vs adminB -> adminA)
		const twoWay = await Promise.all([
			updateEmployeeProfile(adminA, adminB.id, { jobTitle: 'Lead Infra A' }),
			updateEmployeeProfile(adminB, adminA.id, { jobTitle: 'Manager IT B' })
		]);
		expect(twoWay[0].employee.jobTitle).toBe('Lead Infra A');
		expect(twoWay[1].employee.jobTitle).toBe('Manager IT B');
	});

	it('mengelola profil karyawan (nol awal, unik case-insensitive termasuk nonaktif), kompatibel akun lama, dan menjaga kebijakan can()', async () => {
		for (const action of [
			'employee:read',
			'employee:manage',
			'custody:read',
			'custody:issue',
			'custody:return',
			'custody:service',
			'custody:document'
		] as const) {
			expect(can(adminA, action)).toBe(true);
			expect(can({ ...adminA, isActive: false }, action)).toBe(false);
			expect(can(officer, action)).toBe(false);
			expect(can(borrower, action)).toBe(false);
		}
		expect(can(adminA, 'evidence2c:upload', { purpose: 'CUSTODY_ISSUE' })).toBe(true);
		expect(can(officer, 'evidence2c:upload', { purpose: 'CUSTODY_ISSUE' })).toBe(false);
		expect(can(officer, 'evidence2c:upload', { purpose: 'PM_EXECUTION' })).toBe(true);
		expect(can(adminA, 'evidence2c:upload')).toBe(false);

		// Akun lama tanpa profil tetap bisa meminjam sementara tanpa error
		const loanAsset = await createTestAsset();
		const checkoutEv = await mintCameraEvidence(legacyBorrower, 'CHECKOUT');
		const legacyLoan = await createLoan(legacyBorrower, {
			assetId: loanAsset.id,
			evidenceId: checkoutEv.evidence.id,
			purpose: 'Meeting',
			expectedReturnAt: new Date(Date.now() + 86400_000).toISOString()
		});
		expect(legacyLoan.loan.status).toBe('ACTIVE');

		// Tapi akun lama tanpa profil ditolak saat ISSUE custody (422)
		const custodyAsset = await createTestAsset();
		const issueEv = await mintCameraEvidence(adminA, 'CUSTODY_ISSUE');
		await expect(
			issueAssetAssignment(adminA, {
				clientOpId: randomUUID(),
				assetId: custodyAsset.id,
				assetVersion: custodyAsset.version,
				employeeId: legacyBorrower.id,
				evidenceId: issueEv.evidence.id
			})
		).rejects.toMatchObject({ status: 422 });

		// NIK mempertahankan nol awal & menolak duplikasi beda kapital/spasi (termasuk terhadap akun nonaktif)
		const inactiveUser = await prisma.user.create({
			data: {
				name: 'Mantan Pegawai',
				email: `retired-${randomUUID()}@itam.test`,
				passwordHash: 'hash',
				role: 'BORROWER',
				isActive: false,
				employeeCode: '009911'
			}
		});
		expect(inactiveUser.employeeCode).toBe('009911');

		await expect(
			updateEmployeeProfile(adminA, legacyBorrower.id, {
				employeeCode: '  001428  '
			})
		).rejects.toMatchObject({ status: 409 });

		await expect(
			updateEmployeeProfile(adminA, legacyBorrower.id, {
				employeeCode: '009911'
			})
		).rejects.toMatchObject({ status: 409 });

		await expect(
			updateEmployeeProfile(adminA, legacyBorrower.id, {
				departmentId: deptInactiveId
			})
		).rejects.toMatchObject({ status: 400 });

		const updatedLegacy = await updateEmployeeProfile(adminA, legacyBorrower.id, {
			employeeCode: '007701',
			jobTitle: 'Staf Gudang',
			departmentId: deptActiveId
		});
		expect(updatedLegacy.employee.employeeCode).toBe('007701');

		const listRes = await listEmployees(adminA, { search: '007701' });
		expect(listRes.items.some((e) => e.id === legacyBorrower.id)).toBe(true);
	});

	it('menjalankan siklus lengkap ISSUE -> SERVICE_IN -> REPAIRED (tetap ASSIGNED) -> SERVICE_OUT -> RETURN serta memblokir pinjam, nonaktif user, shift, overdue, dan bypass status khusus', async () => {
		const asset = await createTestAsset({
			maintenanceIntervalDays: 30,
			accessories: [
				{ name: 'Adaptor 65W', quantity: 1 },
				{ name: 'Tas Laptop', quantity: 1 }
			]
		});
		await patchProfile(adminA, asset.id, {
			version: asset.version,
			cpu: 'Intel Core i7-1365U',
			ramGb: 16,
			ramType: 'LPDDR5',
			storageGb: 512,
			storageType: 'NVMe',
			os: 'Windows 11',
			osEdition: 'Pro',
			hostname: 'NB-FIN-001428',
			purchasePrice: 24500000,
			poNumber: 'PO-RAHASIA-999'
		});
		const refreshedAsset = await prisma.asset.findUniqueOrThrow({ where: { id: asset.id } });

		// 1. ISSUE awal -> AssetStatus.ASSIGNED + BAST-S
		const issueEv = await mintCameraEvidence(adminA, 'CUSTODY_ISSUE');
		const issued = await issueAssetAssignment(adminA, {
			clientOpId: randomUUID(),
			assetId: asset.id,
			assetVersion: refreshedAsset.version,
			employeeId: borrower.id,
			evidenceId: issueEv.evidence.id,
			note: 'Penyerahan laptop kerja utama'
		});
		expect(issued.idempotentReplay).toBe(false);
		const assignmentId = String(issued.assignment.id);
		expect(issued.assignment.state).toBe('WITH_EMPLOYEE');
		expect((issued.assignment.issueDocument as { documentNo: string }).documentNo).toMatch(
			/^BAST-S-\d{4}-\d{6}$/
		);
		expect((await prisma.asset.findUniqueOrThrow({ where: { id: asset.id } })).status).toBe(
			'ASSIGNED'
		);

		// Pemegang sendiri maupun orang lain TIDAK boleh meminjam sementara aset ASSIGNED (K1)
		const borrowTryEv = await mintCameraEvidence(borrower, 'CHECKOUT');
		await expect(
			createLoan(borrower, {
				assetId: asset.id,
				evidenceId: borrowTryEv.evidence.id,
				purpose: 'Pinjam sendiri',
				expectedReturnAt: new Date(Date.now() + 86400_000).toISOString()
			})
		).rejects.toMatchObject({ code: 'ASSET_NOT_AVAILABLE', status: 409 });

		// Endpoint lama changeAssetSpecialStatus wajib menolak bypass dari ASSIGNED
		await expect(
			changeAssetSpecialStatus(adminA, asset.id, {
				status: 'LOST',
				note: 'Coba bypass custody'
			})
		).rejects.toThrow();

		// Tutup shift & pengingat overdue pinjaman TIDAK memasukkan aset custody
		const shiftItems = await getActiveOutstandingLoanItems();
		expect(shiftItems.some((i) => i.assetId === asset.id)).toBe(false);
		const overdueRun = await runOverdueEscalationJob();
		expect(overdueRun.ok).toBe(true);

		// Penonaktifan user diblokir saat WITH_EMPLOYEE (BR-16)
		await expect(updateUser(adminA, borrower.id, { isActive: false })).rejects.toMatchObject({
			code: 'USER_HOLDS_ASSETS',
			status: 409
		});

		// Tidak boleh mengosongkan employeeCode saat memegang custody aktif
		await expect(
			updateEmployeeProfile(adminA, borrower.id, { employeeCode: null })
		).rejects.toMatchObject({ status: 409 });

		// Ubah master AccessoryTemplate setelah ISSUE -> pengembalian wajib tetap memakai snapshot awal!
		await prisma.accessoryTemplate.create({
			data: { assetId: asset.id, name: 'Mouse Tambahan Baru', quantity: 1 }
		});

		// 2. runPeriodicMaintenanceJob membuat tiket OPEN tanpa menarik barang / mengubah status ASSIGNED
		await prisma.asset.update({
			where: { id: asset.id },
			data: { nextMaintenanceAt: new Date(Date.now() - 3600_000) }
		});
		const periodicJob = await runPeriodicMaintenanceJob({ actorId: adminA.id });
		expect(periodicJob.ok).toBe(true);
		const openTicket = await prisma.maintenanceTicket.findFirstOrThrow({
			where: { assetId: asset.id, status: 'OPEN' }
		});
		expect((await prisma.asset.findUniqueOrThrow({ where: { id: asset.id } })).status).toBe(
			'ASSIGNED'
		);

		// Start standar tanpa assignmentId / bukti SERVICE_IN ditolak!
		await expect(
			startMaintenanceTicket(adminA, openTicket.id, { handler: 'INTERNAL' })
		).rejects.toThrow();

		// 3. Start servis dengan assignmentId + CUSTODY_SERVICE_IN -> IN_MAINTENANCE + Custody IN_SERVICE
		const serviceInEv = await mintCameraEvidence(adminA, 'CUSTODY_SERVICE_IN');
		const startedTicket = await startMaintenanceTicket(adminA, openTicket.id, {
			clientOpId: randomUUID(),
			handler: 'INTERNAL',
			assignmentId,
			serviceInEvidenceId: serviceInEv.evidence.id,
			serviceInCondition: 'NORMAL',
			serviceInNote: 'Diterima IT untuk pembersihan fan dan ganti thermal paste'
		});
		expect(startedTicket.ticket.status).toBe('IN_PROGRESS');
		expect((await prisma.asset.findUniqueOrThrow({ where: { id: asset.id } })).status).toBe(
			'IN_MAINTENANCE'
		);
		expect(
			(await prisma.assetAssignment.findUniqueOrThrow({ where: { id: assignmentId } })).state
		).toBe('IN_SERVICE');

		// Selama IN_SERVICE: user tetap TIDAK boleh dinonaktifkan (BR-16), bypass status khusus ditolak, dan tarik langsung ditolak
		await expect(updateUser(adminA, borrower.id, { isActive: false })).rejects.toMatchObject({
			code: 'USER_HOLDS_ASSETS',
			status: 409
		});
		await expect(
			changeAssetSpecialStatus(adminA, asset.id, { status: 'AVAILABLE', note: 'Bypass servis' })
		).rejects.toThrow();
		const earlyReturnEv = await mintCameraEvidence(adminA, 'CUSTODY_RETURN');
		await expect(
			returnAssetAssignment(adminA, assignmentId, {
				clientOpId: randomUUID(),
				condition: 'NORMAL',
				evidenceId: earlyReturnEv.evidence.id
			})
		).rejects.toMatchObject({ status: 409 });

		// 4. Complete REPAIRED -> Asset kembali ke ASSIGNED (BUKAN AVAILABLE!) & Custody READY_FOR_HANDOFF
		const completedTicket = await completeMaintenanceTicket(adminA, openTicket.id, {
			clientOpId: randomUUID(),
			outcome: 'REPAIRED',
			cost: 0,
			result: 'Thermal paste diganti dan uji suhu stabil'
		});
		expect(completedTicket.ticket.status).toBe('DONE');
		expect((await prisma.asset.findUniqueOrThrow({ where: { id: asset.id } })).status).toBe(
			'ASSIGNED'
		);
		expect(
			(await prisma.assetAssignment.findUniqueOrThrow({ where: { id: assignmentId } })).state
		).toBe('READY_FOR_HANDOFF');

		// Saat READY_FOR_HANDOFF, user tetap tidak boleh dinonaktifkan dan barang tidak bisa dipinjam umum
		await expect(updateUser(adminA, borrower.id, { isActive: false })).rejects.toMatchObject({
			code: 'USER_HOLDS_ASSETS',
			status: 409
		});

		// 5. SERVICE_OUT menyerahkan ulang ke karyawan -> kembali ke WITH_EMPLOYEE
		const serviceOutEv = await mintCameraEvidence(adminA, 'CUSTODY_SERVICE_OUT');
		const handedBack = await handoffCustodyServiceOut(adminA, assignmentId, {
			clientOpId: randomUUID(),
			ticketId: openTicket.id,
			evidenceId: serviceOutEv.evidence.id,
			note: 'Diserahkan kembali ke pemegang'
		});
		expect(handedBack.assignment.state).toBe('WITH_EMPLOYEE');

		// 6. Selisih kurang kelengkapan memblokir RETURN biasa tanpa keputusan kehilangan Admin
		const returnEv = await mintCameraEvidence(adminA, 'CUSTODY_RETURN');
		await expect(
			returnAssetAssignment(adminA, assignmentId, {
				clientOpId: randomUUID(),
				condition: 'NORMAL',
				evidenceId: returnEv.evidence.id,
				accessories: [
					{ name: 'Adaptor 65W', returnedQty: 1, condition: 'NORMAL' },
					{ name: 'Tas Laptop', returnedQty: 0, condition: 'NORMAL' }
				]
			})
		).rejects.toMatchObject({ status: 422 });

		// 7. RETURN lengkap terhadap snapshot awal (mengabaikan Mouse Tambahan Baru yang ditambah belakangan!) -> BAST-K & AVAILABLE
		const returned = await returnAssetAssignment(adminA, assignmentId, {
			clientOpId: randomUUID(),
			condition: 'NORMAL',
			evidenceId: returnEv.evidence.id,
			accessories: [
				{ name: 'Adaptor 65W', returnedQty: 1, condition: 'NORMAL' },
				{ name: 'Tas Laptop', returnedQty: 1, condition: 'NORMAL' }
			],
			note: 'Dikembalikan lengkap dalam kondisi baik'
		});
		expect(returned.assignment.state).toBe('CLOSED');
		expect(returned.assignment.endReason).toBe('RETURNED');
		expect((returned.assignment.returnDocument as { documentNo: string }).documentNo).toMatch(
			/^BAST-K-\d{4}-\d{6}$/
		);
		expect((await prisma.asset.findUniqueOrThrow({ where: { id: asset.id } })).status).toBe(
			'AVAILABLE'
		);

		const summary = await getDashboardSummary(adminA);
		expect(typeof summary.assetsByStatus.ASSIGNED).toBe('number');
	});

	it('menangani RETURN rusak (otomatis buka MaintenanceTicket), LOST, dan RETIRED saat servis dengan decisionRef tanpa BAST-K fiktif', async () => {
		// A. RETURN rusak -> Asset DAMAGED + BAST-K + MaintenanceTicket OPEN otomatis
		const assetDamaged = await createTestAsset();
		const issEv1 = await mintCameraEvidence(adminA, 'CUSTODY_ISSUE');
		const asg1 = await issueAssetAssignment(adminA, {
			clientOpId: randomUUID(),
			assetId: assetDamaged.id,
			assetVersion: assetDamaged.version,
			employeeId: borrower.id,
			evidenceId: issEv1.evidence.id
		});
		const retEv1 = await mintCameraEvidence(adminA, 'CUSTODY_RETURN');
		const dmgEv1 = await mintCameraEvidence(adminA, 'CUSTODY_DAMAGE');

		// Tanpa foto detail kerusakan ditolak
		await expect(
			returnAssetAssignment(adminA, String(asg1.assignment.id), {
				clientOpId: randomUUID(),
				condition: 'DAMAGED',
				evidenceId: retEv1.evidence.id,
				note: 'Engsel layar retak'
			})
		).rejects.toMatchObject({ code: 'EVIDENCE_REQUIRED' });

		const retDamaged = await returnAssetAssignment(adminA, String(asg1.assignment.id), {
			clientOpId: randomUUID(),
			condition: 'DAMAGED',
			evidenceId: retEv1.evidence.id,
			damageEvidenceId: dmgEv1.evidence.id,
			note: 'Engsel layar retak saat perjalanan dinas'
		});
		expect(retDamaged.openedMaintenanceTicketId).toBeTruthy();
		expect((await prisma.asset.findUniqueOrThrow({ where: { id: assetDamaged.id } })).status).toBe(
			'DAMAGED'
		);
		expect(retDamaged.assignment.returnDocument).toBeTruthy();

		// B. LOST -> Asset LOST + Custody CLOSED(LOST) + TANPA BAST-K; setelah ditemukan kembali dapat LOST -> AVAILABLE
		const assetLost = await createTestAsset();
		const issEv2 = await mintCameraEvidence(adminA, 'CUSTODY_ISSUE');
		const asg2 = await issueAssetAssignment(adminA, {
			clientOpId: randomUUID(),
			assetId: assetLost.id,
			assetVersion: assetLost.version,
			employeeId: borrower.id,
			evidenceId: issEv2.evidence.id
		});
		const lostRes = await declareCustodyLost(adminA, String(asg2.assignment.id), {
			clientOpId: randomUUID(),
			decisionRef: 'BA-HILANG-2026-077',
			note: 'Hilang di bandara sesuai berita acara kepolisian'
		});
		expect(lostRes.assignment.state).toBe('CLOSED');
		expect(lostRes.assignment.endReason).toBe('LOST');
		expect(lostRes.assignment.returnDocument).toBeNull();
		expect(
			await prisma.custodyDocument.count({
				where: { event: { assignmentId: String(asg2.assignment.id), kind: 'RETURN' } }
			})
		).toBe(0);
		expect((await prisma.asset.findUniqueOrThrow({ where: { id: assetLost.id } })).status).toBe(
			'LOST'
		);

		// Jika ditemukan kembali, jalur lama LOST -> AVAILABLE tetap sah
		const recovered = await changeAssetSpecialStatus(adminA, assetLost.id, {
			status: 'AVAILABLE',
			note: 'Ditemukan kembali oleh petugas keamanan bandara'
		});
		expect(recovered.asset.status).toBe('AVAILABLE');

		// C. Afkir saat servis custody -> wajib decisionRef, menutup custody RETIRED tanpa BAST-K
		const assetRetired = await createTestAsset();
		const issEv3 = await mintCameraEvidence(adminA, 'CUSTODY_ISSUE');
		const asg3 = await issueAssetAssignment(adminA, {
			clientOpId: randomUUID(),
			assetId: assetRetired.id,
			assetVersion: assetRetired.version,
			employeeId: borrower.id,
			evidenceId: issEv3.evidence.id
		});
		const maint3 = await createMaintenanceTicket(adminA, {
			assetId: assetRetired.id,
			kind: 'REPAIR',
			priority: 2,
			problem: 'Mainboard mati total'
		});
		const srvIn3 = await mintCameraEvidence(adminA, 'CUSTODY_SERVICE_IN');
		await startMaintenanceTicket(adminA, maint3.ticket.id, {
			handler: 'INTERNAL',
			assignmentId: String(asg3.assignment.id),
			serviceInEvidenceId: srvIn3.evidence.id
		});

		// Tanpa decisionRef wajib ditolak
		await expect(
			completeMaintenanceTicket(adminA, maint3.ticket.id, {
				outcome: 'RETIRED',
				cost: 0,
				result: 'Mainboard terbakar tidak ekonomis diperbaiki'
			})
		).rejects.toMatchObject({ status: 400 });

		await completeMaintenanceTicket(adminA, maint3.ticket.id, {
			clientOpId: randomUUID(),
			outcome: 'RETIRED',
			cost: 0,
			result: 'Mainboard terbakar tidak ekonomis diperbaiki',
			decisionRef: 'SK-AFKIR-2026-088'
		});
		expect((await prisma.asset.findUniqueOrThrow({ where: { id: assetRetired.id } })).status).toBe(
			'RETIRED'
		);
		const closedAsg3 = await prisma.assetAssignment.findUniqueOrThrow({
			where: { id: String(asg3.assignment.id) }
		});
		expect(closedAsg3.state).toBe('CLOSED');
		expect(closedAsg3.endReason).toBe('RETIRED');
		expect(
			await prisma.custodyDocument.count({
				where: { event: { assignmentId: closedAsg3.id } }
			})
		).toBe(1); // Hanya BAST-S awal, tanpa BAST-K
	});

	it('menjamin keamanan konkurensi paralel, rollback keranjang penuh, idempotensi Operation2C, dan trigger langsung PostgreSQL dua koneksi', async () => {
		// 1. Dua ISSUE paralel pada satu aset -> tepat 1 pemenang, 1 kalah 409, tepat 1 BAST-S
		const raceAsset = await createTestAsset();
		const [evA, evB] = await Promise.all([
			mintCameraEvidence(adminA, 'CUSTODY_ISSUE'),
			mintCameraEvidence(adminB, 'CUSTODY_ISSUE')
		]);
		const twoIssues = await Promise.allSettled([
			issueAssetAssignment(adminA, {
				clientOpId: randomUUID(),
				assetId: raceAsset.id,
				assetVersion: raceAsset.version,
				employeeId: borrower.id,
				evidenceId: evA.evidence.id
			}),
			issueAssetAssignment(adminB, {
				clientOpId: randomUUID(),
				assetId: raceAsset.id,
				assetVersion: raceAsset.version,
				employeeId: adminA.id,
				evidenceId: evB.evidence.id
			})
		]);
		expect(twoIssues.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
		expect(twoIssues.filter((r) => r.status === 'rejected')).toHaveLength(1);
		expect(await prisma.assetAssignment.count({ where: { assetId: raceAsset.id } })).toBe(1);

		// 2. ISSUE vs keranjang multi-barang (createLoan) -> bila 1 aset kalah oleh custody, seluruh keranjang rollback penuh
		const cartAsset1 = await createTestAsset();
		const cartAsset2 = await createTestAsset();
		const [issCartEv, loanCartEv1, loanCartEv2] = await Promise.all([
			mintCameraEvidence(adminA, 'CUSTODY_ISSUE'),
			mintCameraEvidence(borrower, 'CHECKOUT'),
			mintCameraEvidence(borrower, 'CHECKOUT')
		]);
		await issueAssetAssignment(adminA, {
			clientOpId: randomUUID(),
			assetId: cartAsset2.id,
			assetVersion: cartAsset2.version,
			employeeId: borrower.id,
			evidenceId: issCartEv.evidence.id
		});
		await expect(
			createLoan(borrower, {
				purpose: 'Seminar Keranjang',
				expectedReturnAt: new Date(Date.now() + 86400_000).toISOString(),
				items: [
					{ assetId: cartAsset1.id, checkoutEvidenceId: loanCartEv1.evidence.id },
					{ assetId: cartAsset2.id, checkoutEvidenceId: loanCartEv2.evidence.id }
				]
			})
		).rejects.toMatchObject({ code: 'ASSET_NOT_AVAILABLE' });
		// cartAsset1 harus tetap AVAILABLE (rollback keranjang penuh!)
		expect((await prisma.asset.findUniqueOrThrow({ where: { id: cartAsset1.id } })).status).toBe(
			'AVAILABLE'
		);

		// 3. ISSUE vs PENDING_APPROVAL loan & sync offline -> tidak pernah tumpang tindih
		const pendingAsset = await createTestAsset({ requiresApproval: true });
		const pendingLoanEv = await mintCameraEvidence(borrower, 'CHECKOUT');
		const pendingLoan = await createLoan(borrower, {
			assetId: pendingAsset.id,
			evidenceId: pendingLoanEv.evidence.id,
			purpose: 'Uji Approval',
			expectedReturnAt: new Date(Date.now() + 86400_000).toISOString()
		});
		expect(pendingLoan.loan.status).toBe('PENDING_APPROVAL');
		const blockedIssueEv = await mintCameraEvidence(adminA, 'CUSTODY_ISSUE');
		const [issueVsApprove, approveRes] = await Promise.allSettled([
			issueAssetAssignment(adminA, {
				clientOpId: randomUUID(),
				assetId: pendingAsset.id,
				assetVersion: 0,
				employeeId: borrower.id,
				evidenceId: blockedIssueEv.evidence.id
			}),
			approveLoan(adminA, pendingLoan.loan.id)
		]);
		expect(issueVsApprove.status).toBe('rejected');
		expect(approveRes.status).toBe('fulfilled');

		// Sync offline LOAN_CREATE atas aset yang sudah ASSIGNED menghasilkan CONFLICT (bukan crash)
		const syncCheckEv = await mintCameraEvidence(borrower, 'CHECKOUT');
		const syncRes = await processSyncBatch(borrower, {
			operations: [
				{
					clientOpId: randomUUID(),
					type: 'LOAN_CREATE',
					clientCreatedAt: new Date().toISOString(),
					payload: {
						assetId: cartAsset2.id,
						evidenceId: syncCheckEv.evidence.id,
						purpose: 'Offline Pinjam',
						expectedReturnAt: new Date(Date.now() + 86400_000).toISOString()
					}
				}
			]
		});
		expect(syncRes.results[0]?.status).toBe('CONFLICT');

		// 4. Operation2C: replay paralel menghasilkan tepat 1 BAST-K; aktor/payload berbeda 409; aktor dinonaktifkan ditolak
		const activeAsg = await prisma.assetAssignment.findFirstOrThrow({
			where: { assetId: cartAsset2.id, endedAt: null }
		});
		const retReplayEv = await mintCameraEvidence(adminA, 'CUSTODY_RETURN');
		const sharedReturnOpId = randomUUID();
		const returnPayload = {
			clientOpId: sharedReturnOpId,
			condition: 'NORMAL' as const,
			evidenceId: retReplayEv.evidence.id,
			note: 'Replay paralel aman'
		};
		const parallelReplay = await Promise.all([
			returnAssetAssignment(adminA, activeAsg.id, returnPayload),
			returnAssetAssignment(adminA, activeAsg.id, returnPayload)
		]);
		expect((parallelReplay[0].assignment.returnDocument as { documentNo: string }).documentNo).toBe(
			(parallelReplay[1].assignment.returnDocument as { documentNo: string }).documentNo
		);
		expect(
			await prisma.custodyDocument.count({
				where: { event: { assignmentId: activeAsg.id, kind: 'RETURN' } }
			})
		).toBe(1);

		// Payload berbeda dengan clientOpId sama -> 409
		await expect(
			returnAssetAssignment(adminA, activeAsg.id, {
				...returnPayload,
				note: 'Isi dimodifikasi'
			})
		).rejects.toMatchObject({ status: 409 });

		// Aktor berbeda dengan clientOpId sama -> 409
		await expect(returnAssetAssignment(adminB, activeAsg.id, returnPayload)).rejects.toMatchObject({
			status: 409
		});

		// Aktor dinonaktifkan -> replay ditolak (401)
		const tempAdmin = await prisma.user.create({
			data: {
				name: 'Admin Sementara',
				email: `temp-admin-${randomUUID()}@itam.test`,
				passwordHash: 'hash',
				role: 'ADMIN',
				isActive: true,
				mfaSecret: 'JBSWY3DPEHPK3PXP'
			}
		});
		const tempActor: PolicyUser = { id: tempAdmin.id, role: 'ADMIN', isActive: true };
		const tempAsset = await createTestAsset();
		const tempEv = await mintCameraEvidence(tempActor, 'CUSTODY_ISSUE');
		const tempOpId = randomUUID();
		const tempIssueBody = {
			clientOpId: tempOpId,
			assetId: tempAsset.id,
			assetVersion: tempAsset.version,
			employeeId: borrower.id,
			evidenceId: tempEv.evidence.id
		};
		await issueAssetAssignment(tempActor, tempIssueBody);
		await prisma.user.update({ where: { id: tempAdmin.id }, data: { isActive: false } });
		await expect(issueAssetAssignment(tempActor, tempIssueBody)).rejects.toMatchObject({
			status: 401
		});

		// 5. Uji trigger langsung PostgreSQL (immutability + konsistensi deferred + dua koneksi)
		for (const sql of [
			`UPDATE "CustodyDocument" SET "snapshot" = '{}'`,
			`DELETE FROM "CustodyDocument"`,
			`TRUNCATE "CustodyDocument"`,
			`UPDATE "CustodyEvent" SET "note" = 'ubah'`,
			`DELETE FROM "CustodyEvent"`,
			`UPDATE "Operation2C" SET "action" = 'HACK'`,
			`DELETE FROM "AssetAssignment"`
		]) {
			await expect(prisma.$executeRawUnsafe(sql)).rejects.toThrow();
		}

		// Mengubah Asset.status = 'ASSIGNED' lewat SQL tanpa AssetAssignment terbuka ditolak oleh deferred constraint trigger!
		const freeAsset = await createTestAsset();
		await expect(
			secondConn.$executeRawUnsafe(
				`UPDATE "Asset" SET "status" = 'ASSIGNED' WHERE id = $1`,
				freeAsset.id
			)
		).rejects.toThrow();

		// Menyisipkan LoanItem terbuka lewat SQL langsung pada aset yang sedang memiliki AssetAssignment terbuka ditolak oleh trigger FOR UPDATE!
		await expect(
			secondConn.$executeRawUnsafe(
				`INSERT INTO "LoanItem" ("id", "loanId", "assetId") VALUES ($1, $2, $3)`,
				randomUUID(),
				pendingLoan.loan.id,
				tempAsset.id
			)
		).rejects.toThrow();
	});

	it('menegakkan otorisasi ketat antarperan, aturan bukti foto kamera, kegagalan audit transaksional, dan uji canary DTO tanpa kebocoran', async () => {
		const canaryEmp = await prisma.user.create({
			data: {
				name: 'Pegawai Canary',
				email: `canary-${randomUUID()}@itam.test`,
				passwordHash: 'hash',
				role: 'BORROWER',
				isActive: true,
				departmentId: deptActiveId,
				employeeCode: 'CANARY-NIK-009871',
				jobTitle: 'CANARY-JABATAN-RAHASIA'
			}
		});
		const canaryAsset = await createTestAsset();
		const canaryIssueEv = await mintCameraEvidence(adminA, 'CUSTODY_ISSUE');
		const canaryIssued = await issueAssetAssignment(adminA, {
			clientOpId: randomUUID(),
			assetId: canaryAsset.id,
			assetVersion: canaryAsset.version,
			employeeId: canaryEmp.id,
			evidenceId: canaryIssueEv.evidence.id,
			note: 'CANARY-CUSTODY-NOTE-INTERNAL'
		});
		const canaryAsgId = String(canaryIssued.assignment.id);
		const canaryDocId = (canaryIssued.assignment.issueDocument as { id: string }).id;

		// 1. OFFICER & BORROWER wajib ditolak 403 di seluruh endpoint karyawan, custody, BAST PDF, dan foto CUSTODY_* (termasuk signed URL sah!)
		for (const nonAdmin of [officer, borrower]) {
			expect((await employeesGet(makeEvent({ user: nonAdmin }))).status).toBe(403);
			expect(
				(await employeeDetailGet(makeEvent({ user: nonAdmin, id: canaryEmp.id }))).status
			).toBe(403);
			expect(
				(
					await employeePatch(
						makeEvent({
							user: nonAdmin,
							id: canaryEmp.id,
							method: 'PATCH',
							body: { jobTitle: 'Hack' }
						})
					)
				).status
			).toBe(403);
			expect((await assignmentsGet(makeEvent({ user: nonAdmin }))).status).toBe(403);
			expect((await assignmentsPost(makeEvent({ user: nonAdmin, body: {} }))).status).toBe(403);
			expect(
				(await assignmentDetailGet(makeEvent({ user: nonAdmin, id: canaryAsgId }))).status
			).toBe(403);
			expect(
				(await assignmentReturnPost(makeEvent({ user: nonAdmin, id: canaryAsgId, body: {} })))
					.status
			).toBe(403);
			expect(
				(await assignmentLostPost(makeEvent({ user: nonAdmin, id: canaryAsgId, body: {} }))).status
			).toBe(403);
			expect(
				(await assignmentServiceOutPost(makeEvent({ user: nonAdmin, id: canaryAsgId, body: {} })))
					.status
			).toBe(403);
			expect((await bastPdfGet(makeEvent({ user: nonAdmin, id: canaryDocId }))).status).toBe(403);
			expect(
				(await evidenceDetailGet(makeEvent({ user: nonAdmin, id: canaryIssueEv.evidence.id })))
					.status
			).toBe(403);
			expect(
				(
					await evidenceFileGet(
						makeEvent({
							user: nonAdmin,
							id: canaryIssueEv.evidence.id,
							path: canaryIssueEv.signedUrl
						})
					)
				).status
			).toBe(403);
		}

		// 2. Tolak galeri, tanpa captureSource eksplisit, mock location, purpose silang, foto admin lain, dan signed URL kedaluwarsa
		for (const badCapture of ['GALLERY', undefined]) {
			const badRes = await evidenceUploadPost(
				makeEvent({
					user: adminA,
					body: {
						purpose: 'CUSTODY_ISSUE',
						...(badCapture ? { captureSource: badCapture } : {}),
						takenAtDevice: new Date().toISOString(),
						locationId,
						imageBase64: VALID_JPEG.toString('base64')
					}
				})
			);
			expect(badRes.status).toBe(400);
		}

		await expect(
			mintCameraEvidence(adminA, 'CUSTODY_ISSUE', { isMockLocation: true })
		).rejects.toMatchObject({ code: 'MOCK_LOCATION_BLOCKED' });

		const wrongPurposeEv = await mintCameraEvidence(adminA, 'CUSTODY_RETURN');
		const otherAdminEv = await mintCameraEvidence(adminB, 'CUSTODY_ISSUE');
		const freshTestAsset = await createTestAsset();

		for (const badEvId of [
			wrongPurposeEv.evidence.id,
			otherAdminEv.evidence.id,
			canaryIssueEv.evidence.id // sudah terpakai
		]) {
			await expect(
				issueAssetAssignment(adminA, {
					clientOpId: randomUUID(),
					assetId: freshTestAsset.id,
					assetVersion: freshTestAsset.version,
					employeeId: canaryEmp.id,
					evidenceId: badEvId
				})
			).rejects.toThrow();
		}

		const expiredUrl = canaryIssueEv.signedUrl.replace(/expires=\d+/, 'expires=1000');
		expect(
			(
				await evidenceFileGet(
					makeEvent({ user: adminA, id: canaryIssueEv.evidence.id, path: expiredUrl })
				)
			).status
		).toBe(403);

		// 3. Canary DTO check: marker privat TIDAK PERNAH muncul di respons endpoint biasa mana pun!
		const ticketCat = await createTicketCategory(adminA, {
			name: 'Hardware-' + randomUUID(),
			defaultType: 'INCIDENT',
			responseSlaMinutes: 60,
			resolveSlaMinutes: 480,
			isActive: true
		});
		const supTicket = await createSupportTicket(borrower, {
			categoryId: ticketCat.category.id,
			priority: 2,
			title: 'Cek layar aset custody',
			description: 'Uji tiket terkait aset custody',
			assetId: canaryAsset.id
		});

		for (const viewer of [borrower, officer, adminA]) {
			const [meRes, listAst, detAst, scanAst, handovers, cats] = await Promise.all([
				Promise.resolve(
					meGet(
						makeEvent({
							user: { id: canaryEmp.id, role: 'BORROWER', isActive: true }
						})
					)
				).then((r: Response) => r.json()),
				listAssets(viewer, { search: canaryAsset.code }).then((p) =>
					mapAssetListResponseDto(viewer, p)
				),
				getAssetDetail(viewer, canaryAsset.id).then((p) => mapAssetDetailResponseDto(viewer, p)),
				getAssetScanInfo(viewer, { qrToken: canaryAsset.qrToken }).then((p) =>
					mapAssetScanResponseDto(viewer, p)
				),
				listHandovers(viewer, { participantSearch: 'Pegawai Canary' }).then((p) =>
					mapHandoverListResponseDto(viewer, p)
				),
				listTicketCategories(viewer, {})
			]);

			// Suntikkan juga objek kotor ber-canary untuk memastikan stripForbiddenKeysDeep menyapu semuanya
			const poisonedPayloads = [
				meRes,
				listAst,
				detAst,
				scanAst,
				handovers,
				cats,
				mapSupportTicketRecordDto(viewer, {
					...supTicket.ticket,
					requester: {
						id: canaryEmp.id,
						name: canaryEmp.name,
						employeeCode: 'CANARY-NIK-009871',
						jobTitle: 'CANARY-JABATAN-RAHASIA'
					},
					asset: {
						...canaryAsset,
						assignmentId: canaryAsgId,
						custodyEvents: [{ note: 'CANARY-CUSTODY-NOTE-INTERNAL' }]
					}
				}),
				mapLoanListResponseDto(viewer, {
					items: [
						{
							id: 'l1',
							borrower: {
								id: canaryEmp.id,
								name: canaryEmp.name,
								employeeCode: 'CANARY-NIK-009871',
								jobTitle: 'CANARY-JABATAN-RAHASIA'
							}
						}
					]
				}),
				mapEvidenceResponseDto(viewer, {
					evidence: {
						...canaryIssueEv.evidence,
						user: {
							id: canaryEmp.id,
							name: canaryEmp.name,
							employeeCode: 'CANARY-NIK-009871',
							jobTitle: 'CANARY-JABATAN-RAHASIA'
						}
					}
				}),
				mapSyncBatchResponseDto(viewer, {
					summary: { total: 1 },
					results: [
						{
							clientOpId: 'op-1',
							status: 'ACCEPTED',
							data: {
								employeeCode: 'CANARY-NIK-009871',
								jobTitle: 'CANARY-JABATAN-RAHASIA',
								contentSha256: canaryIssueEv.evidence.contentSha256,
								purgePendingAt: new Date().toISOString()
							}
						}
					]
				}),
				await toErrorResponse(
					new AppError('VALIDATION_ERROR', 'Uji redaksi error', {
						employeeCode: 'CANARY-NIK-009871',
						jobTitle: 'CANARY-JABATAN-RAHASIA',
						contentSha256: 'deadbeef'
					})
				).json()
			];

			const serialized = JSON.stringify(poisonedPayloads);
			expect(serialized).not.toContain('CANARY-NIK-009871');
			expect(serialized).not.toContain('CANARY-JABATAN-RAHASIA');
			expect(serialized).not.toContain('CANARY-CUSTODY-NOTE-INTERNAL');
			expect(serialized).not.toMatch(
				/"(employeeCode|jobTitle|assetAssignments|custodyEvents|custodyDocuments|contentSha256|purgePendingAt|assignmentId)"/
			);

			// Scan aset ASSIGNED tidak menawarkan BORROW/RETURN dan tidak membocorkan nama pemegang
			expect(scanAst.asset.status).toBe('ASSIGNED');
			expect(scanAst.allowedActions).toEqual([]);
			expect(scanAst.currentHolder).toBeNull();
			expect(JSON.stringify(scanAst)).not.toContain('Pegawai Canary');
		}

		// Laporan inventaris umum juga tidak memuat NIK atau nama pemegang custody
		const assetReport = await buildReportDataset(adminA, 'assets', {
			format: 'json',
			page: 1,
			pageSize: 20
		});
		expect(JSON.stringify(assetReport)).not.toContain('CANARY-NIK-009871');
		expect(JSON.stringify(assetReport)).not.toContain('Pegawai Canary');

		// 4. Kegagalan tulis AuditLog membatalkan penerbitan BAST maupun unduhan PDF (BR-13)
		const rollbackAsset = await createTestAsset();
		const rollbackEv = await mintCameraEvidence(adminA, 'CUSTODY_ISSUE');
		await prisma.$executeRawUnsafe(
			`ALTER TABLE "AuditLog" ADD CONSTRAINT deny_2c1_audit CHECK (action NOT IN ('BAST_ISSUED', 'BAST_DOWNLOADED')) NOT VALID`
		);
		try {
			await expect(
				issueAssetAssignment(adminA, {
					clientOpId: randomUUID(),
					assetId: rollbackAsset.id,
					assetVersion: rollbackAsset.version,
					employeeId: canaryEmp.id,
					evidenceId: rollbackEv.evidence.id
				})
			).rejects.toThrow();

			expect(await prisma.assetAssignment.count({ where: { assetId: rollbackAsset.id } })).toBe(0);
			expect(
				(await prisma.asset.findUniqueOrThrow({ where: { id: rollbackAsset.id } })).status
			).toBe('AVAILABLE');

			const pdfDenied = await bastPdfGet(makeEvent({ user: adminA, id: canaryDocId }));
			expect(pdfDenied.status).toBe(500);
			expect(pdfDenied.headers.get('content-type')).not.toContain('application/pdf');
		} finally {
			await prisma.$executeRawUnsafe(`ALTER TABLE "AuditLog" DROP CONSTRAINT deny_2c1_audit`);
		}
	});

	it('merender PDF A4 BAST-S & BAST-K (aksesori panjang, pembalikan pihak, snapshot beku) serta tahan retensi 2-fase BR-18, pemulihan crash purgePendingAt, dan deteksi korupsi hash', async () => {
		vi.stubEnv('COMPANY_NAME', 'PT Nusantara Digital Terpadu');

		// Buat aset dengan banyak aksesori panjang untuk menguji pembungkusan teks & keutuhan blok tanda tangan
		const longAccessories = Array.from({ length: 14 }, (_, idx) => ({
			name: `Perangkat Kelengkapan Standar Seri Enterprise Nomor ${idx + 1} dengan Kabel Pelindung Ganda`,
			quantity: (idx % 2) + 1
		}));
		const pdfAsset = await createTestAsset({ accessories: longAccessories });
		await patchProfile(adminA, pdfAsset.id, {
			version: pdfAsset.version,
			cpu: 'AMD Ryzen 7 PRO 7840U',
			ramGb: 32,
			ramType: 'LPDDR5X',
			storageGb: 1024,
			storageType: 'NVMe Gen4',
			os: 'Windows 11',
			osEdition: 'Enterprise',
			hostname: 'NB-CORP-7840',
			purchasePrice: 31999000,
			poNumber: 'PO-SECRET-2026',
			remoteProvider: 'RustDesk',
			remoteId: 'REMOTE-SECRET-991'
		});
		const readyAsset = await prisma.asset.findUniqueOrThrow({ where: { id: pdfAsset.id } });

		const issuePhoto = await mintCameraEvidence(adminA, 'CUSTODY_ISSUE');
		const issued = await issueAssetAssignment(adminA, {
			clientOpId: randomUUID(),
			assetId: pdfAsset.id,
			assetVersion: readyAsset.version,
			employeeId: borrower.id,
			evidenceId: issuePhoto.evidence.id,
			note: 'Penyerahan unit lengkap dengan 14 kelengkapan standar'
		});
		const asgId = String(issued.assignment.id);
		const bastS = issued.assignment.issueDocument as { id: string; documentNo: string };

		const returnPhoto = await mintCameraEvidence(adminA, 'CUSTODY_RETURN');
		const returned = await returnAssetAssignment(adminA, asgId, {
			clientOpId: randomUUID(),
			condition: 'NORMAL',
			evidenceId: returnPhoto.evidence.id,
			note: 'Pengembalian unit lengkap setelah proyek selesai'
		});
		const bastK = returned.assignment.returnDocument as { id: string; documentNo: string };

		// 1. Verifikasi isi PDF BAST-S & BAST-K, pembalikan peran pihak, rujukan BAST-S pada BAST-K, dan tidak ada data rahasia
		const pdfS = await extractPdfText(await bastPdfGet(makeEvent({ user: adminA, id: bastS.id })));
		const pdfK = await extractPdfText(await bastPdfGet(makeEvent({ user: adminA, id: bastK.id })));
		expect(pdfS.pageCount).toBeGreaterThanOrEqual(1);
		expect(pdfK.pageCount).toBeGreaterThanOrEqual(1);

		for (const expected of [
			'PT Nusantara Digital Terpadu',
			bastS.documentNo,
			'PENYERAHAN PERANGKAT IT (BAST-S)',
			'Siti Karyawan',
			'001428',
			'Analis Keuangan',
			'Operasional Utama',
			'Admin Satu',
			pdfAsset.code,
			pdfAsset.serialNumber,
			'AMD Ryzen 7 PRO 7840U',
			'Yang Menyerahkan (Petugas IT)',
			'Yang Menerima (Karyawan)'
		]) {
			expect(pdfS.decoded).toContain(expected);
		}

		for (const expectedReturn of [
			bastK.documentNo,
			bastS.documentNo, // rujukan nomor BAST serah awal pada BAST kembali!
			'PENGEMBALIAN PERANGKAT IT (BAST-K)',
			'Yang Mengembalikan (Karyawan)',
			'Yang Menerima (Petugas IT)'
		]) {
			expect(pdfK.decoded).toContain(expectedReturn);
		}

		for (const forbidden of [
			'31999000',
			'PO-SECRET-2026',
			'REMOTE-SECRET-991',
			pdfAsset.qrToken,
			issuePhoto.evidence.imageKey
		]) {
			expect(pdfS.decoded).not.toContain(forbidden);
			expect(pdfK.decoded).not.toContain(forbidden);
		}

		expect(
			await prisma.auditLog.count({
				where: { entityId: bastS.id, action: 'BAST_DOWNLOADED' }
			})
		).toBe(1);

		// 2. Ubah master perusahaan, profil karyawan, dan nama aset -> cetak ulang tetap memakai snapshot beku semula!
		vi.stubEnv('COMPANY_NAME', 'PT Nama Baru Berubah');
		await updateEmployeeProfile(adminA, borrower.id, { jobTitle: 'Direktur Utama Baru' });
		await prisma.asset.update({
			where: { id: pdfAsset.id },
			data: { name: 'Nama Aset Sudah Diganti' }
		});
		const pdfSReprint = await extractPdfText(
			await bastPdfGet(makeEvent({ user: adminA, id: bastS.id }))
		);
		expect(pdfSReprint.decoded).toContain('PT Nusantara Digital Terpadu');
		expect(pdfSReprint.decoded).toContain('Analis Keuangan');
		expect(pdfSReprint.decoded).not.toContain('Direktur Utama Baru');
		expect(pdfSReprint.decoded).not.toContain('Nama Aset Sudah Diganti');

		// Restore jabatan borrower
		await updateEmployeeProfile(adminA, borrower.id, { jobTitle: 'Analis Keuangan' });

		// 3. Deteksi korupsi berkas fisik foto sebelum retensi -> melempar INTERNAL_ERROR terpantau (500)
		const returnFilePath = resolve(
			process.cwd(),
			'.storage',
			'evidence',
			returnPhoto.evidence.imageKey
		);
		await writeFile(returnFilePath, Buffer.concat([VALID_JPEG, Buffer.from('TAMPERED')]));
		await expect(downloadCustodyDocumentPdf(adminA, bastK.id)).rejects.toMatchObject({
			code: 'INTERNAL_ERROR',
			status: 500
		});

		// 4. Simulasi crash di antara Fase 1 (purgePendingAt terisi & berkas dihapus) dan Fase 2 (purgedAt belum terisi)
		const issueFilePath = resolve(
			process.cwd(),
			'.storage',
			'evidence',
			issuePhoto.evidence.imageKey
		);
		await prisma.evidence.update({
			where: { id: issuePhoto.evidence.id },
			data: {
				receivedAtServer: new Date(Date.now() - 400 * 86400_000),
				purgePendingAt: new Date(),
				latitude: -6.2,
				longitude: 106.816,
				accuracyM: 8
			}
		});
		await deletePrivateEvidenceFile(issuePhoto.evidence.imageKey);
		expect(existsSync(issueFilePath)).toBe(false);

		// Saat purgePendingAt sudah terisi: unduh foto langsung ditolak 404, dan cetak PDF BAST-S otomatis memuat keterangan BR-18 tanpa gagal!
		expect(
			(
				await evidenceFileGet(
					makeEvent({
						user: adminA,
						id: issuePhoto.evidence.id,
						path: issuePhoto.signedUrl
					})
				)
			).status
		).toBe(404);
		const pdfDuringPendingPurge = await extractPdfText(
			await bastPdfGet(makeEvent({ user: adminA, id: bastS.id }))
		);
		expect(pdfDuringPendingPurge.decoded).toContain('Keterangan Retensi (BR-18)');

		// Eksekusi runEvidenceRetentionJob menyelesaikan recovery crash secara idempoten + paralel dengan unduh PDF & ISSUE baru
		const parallelAsset = await createTestAsset();
		const freshIssueEv = await mintCameraEvidence(adminA, 'CUSTODY_ISSUE');
		const [retentionJobRes, pdfAfterRes, parallelIssueRes] = await Promise.all([
			runEvidenceRetentionJob({ retentionDays: 365, actorId: adminA.id }),
			bastPdfGet(makeEvent({ user: adminA, id: bastS.id })),
			issueAssetAssignment(adminA, {
				clientOpId: randomUUID(),
				assetId: parallelAsset.id,
				assetVersion: parallelAsset.version,
				employeeId: borrower.id,
				evidenceId: freshIssueEv.evidence.id
			})
		]);

		expect(retentionJobRes.ok).toBe(true);
		expect(retentionJobRes.summary.purgedCount).toBeGreaterThanOrEqual(1);
		expect(pdfAfterRes.status).toBe(200);
		expect(parallelIssueRes.assignment.state).toBe('WITH_EMPLOYEE');

		const finalizedEv = await prisma.evidence.findUniqueOrThrow({
			where: { id: issuePhoto.evidence.id }
		});
		expect(finalizedEv.purgedAt).not.toBeNull();
		expect(finalizedEv.purgePendingAt).toBeNull();
		expect(finalizedEv.latitude).toBeNull();
		expect(finalizedEv.longitude).toBeNull();

		// Verifikasi listAssetAssignments, getAssetAssignmentDetail, dan getEmployeeDetail tetap rapi setelah purge
		const [listCustody, detailCustody, empDetail] = await Promise.all([
			listAssetAssignments(adminA, { employeeId: borrower.id }),
			getAssetAssignmentDetail(adminA, asgId),
			getEmployeeDetail(adminA, borrower.id)
		]);
		expect(listCustody.items.length).toBeGreaterThanOrEqual(2);
		expect(detailCustody.assignment.id).toBe(asgId);
		expect(empDetail.assignments.length).toBeGreaterThanOrEqual(2);
	});
});
