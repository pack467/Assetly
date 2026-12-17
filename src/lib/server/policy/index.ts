import { AppError } from '$lib/shared/errors';

export type PolicyRole = 'ADMIN' | 'OFFICER' | 'BORROWER';

export interface PolicyUser {
	id: string;
	role: PolicyRole;
	isActive?: boolean;
}

export type PolicyAction =
	| 'asset:read'
	| 'master:manage'
	| 'department:lookup'
	| 'cmdb:read'
	| 'asset_secret:metadata'
	| 'asset_secret:write'
	| 'asset_secret:reveal'
	| 'loan:create'
	| 'loan:approve'
	| 'loan:cancel'
	| 'loan:return'
	| 'loan:read'
	| 'handover:create'
	| 'handover:confirm'
	| 'shift:manage'
	| 'shift:force-close'
	| 'shift:read_all'
	| 'ticket:create'
	| 'ticket:manage'
	| 'maintenance:create'
	| 'consumable:read'
	| 'consumable:out'
	| 'ipam:read'
	| 'consumable:manage'
	| 'consumable:in'
	| 'consumable:correct'
	| 'ipam:manage'
	| 'gate_pass:issue'
	| 'gate_pass:document'
	| 'account:read'
	| 'account:grant'
	| 'account:revoke'
	| 'clearance:read'
	| 'clearance:open'
	| 'clearance:cancel'
	| 'clearance:document'
	| 'clearance:finalize'
	| 'license:read'
	| 'license:manage'
	| 'license:assign'
	| 'license:release'
	| 'employee:read'
	| 'employee:manage'
	| 'custody:read'
	| 'custody:issue'
	| 'custody:return'
	| 'custody:service'
	| 'custody:document'
	| 'evidence2c:upload'
	| 'evidence2c:read'
	| 'maintenance:manage'
	| 'maintenance:read'
	| 'handover:document'
	| 'helpdesk:category_manage'
	| 'helpdesk:create'
	| 'helpdesk:read'
	| 'helpdesk:work'
	| 'helpdesk:confirm_close'
	| 'outage:read_banner'
	| 'outage:read'
	| 'outage:manage'
	| 'job:trigger'
	| 'notification:manage'
	| 'asset:set_terminal_status'
	| 'risk:read'
	| 'audit:read'
	| 'map:read'
	| 'report:read'
	| 'session:revoke';

export interface PolicyResource {
	employeeId?: string;
	borrowerId?: string;
	createdById?: string;
	giverId?: string;
	receiverId?: string;
	userId?: string;
	requesterId?: string | null;
	handledByOfficer?: boolean;
	purpose?: string;
	uploaderId?: string | null;
	canReadPm?: boolean;
}

const CUSTODY_EVIDENCE_PURPOSES = new Set<string>([
	'CUSTODY_ISSUE',
	'CUSTODY_RETURN',
	'CUSTODY_SERVICE_IN',
	'CUSTODY_SERVICE_OUT',
	'CUSTODY_DAMAGE'
]);

/**
 * Fungsi kebijakan otorisasi terpusat sesuai Bagian 3.2 PROJECT_SPEC.md.
 * Semua endpoint wajib memanggil can() / assertCan() di server (BR-03).
 */
export function can(
	user: PolicyUser | null | undefined,
	action: PolicyAction,
	resource?: PolicyResource
): boolean {
	if (!user || user.isActive === false) {
		return false;
	}

	const role = user.role;

	switch (action) {
		// Login, scan QR, lihat info barang: Semua role
		case 'asset:read':
			return role === 'ADMIN' || role === 'OFFICER' || role === 'BORROWER';

		// Staf aktif dapat membaca persediaan dan IPAM serta mencatat pengeluaran.
		case 'consumable:read':
		case 'consumable:out':
		case 'ipam:read':
			return user.isActive === true && (role === 'ADMIN' || role === 'OFFICER');
		case 'clearance:finalize':
			return (
				role === 'ADMIN' &&
				user.isActive === true &&
				!!resource?.employeeId &&
				resource.employeeId !== user.id
			);
		case 'consumable:manage':
		case 'consumable:in':
		case 'consumable:correct':
		case 'ipam:manage':
		case 'gate_pass:issue':
		case 'gate_pass:document':
		case 'asset_secret:metadata':
		case 'asset_secret:write':
		case 'asset_secret:reveal':
		case 'account:read':
		case 'account:grant':
		case 'account:revoke':
		case 'clearance:read':
		case 'clearance:open':
		case 'clearance:cancel':
		case 'clearance:document':
		case 'license:read':
		case 'license:manage':
		case 'license:assign':
		case 'license:release':
		case 'employee:read':
		case 'employee:manage':
		case 'custody:read':
		case 'custody:issue':
		case 'custody:return':
		case 'custody:service':
		case 'custody:document':
			return role === 'ADMIN' && user.isActive === true;

		case 'evidence2c:upload': {
			if (user.isActive !== true || !resource?.purpose) return false;
			if (CUSTODY_EVIDENCE_PURPOSES.has(resource.purpose)) {
				return role === 'ADMIN';
			}
			if (resource.purpose === 'PM_EXECUTION') {
				return role === 'ADMIN' || role === 'OFFICER';
			}
			return false;
		}

		case 'evidence2c:read': {
			if (user.isActive !== true || !resource?.purpose) return false;
			if (CUSTODY_EVIDENCE_PURPOSES.has(resource.purpose)) {
				return role === 'ADMIN';
			}
			if (resource.purpose === 'PM_EXECUTION') {
				if (role === 'ADMIN') return true;
				if (role === 'OFFICER') {
					return (
						resource.canReadPm === true ||
						Boolean(resource.uploaderId && resource.uploaderId === user.id)
					);
				}
			}
			return false;
		}
		case 'master:manage':
			return role === 'ADMIN';

		// Membuat peminjaman: ADMIN, OFFICER, atau BORROWER (hanya untuk dirinya sendiri)
		case 'loan:create':
			if (role === 'ADMIN' || role === 'OFFICER') return true;
			if (role === 'BORROWER') {
				return !resource?.borrowerId || resource.borrowerId === user.id;
			}
			return false;

		// Menyetujui / menolak peminjaman: Hanya ADMIN
		case 'loan:approve':
			return role === 'ADMIN';

		// Membatalkan peminjaman sebelum disetujui: ADMIN atau peminjam pemilik
		case 'loan:cancel':
			if (role === 'ADMIN') return true;
			return Boolean(resource?.borrowerId && resource.borrowerId === user.id);

		// Mengembalikan barang: ADMIN, OFFICER, atau BORROWER (hanya peminjaman miliknya)
		case 'loan:return':
			if (role === 'ADMIN' || role === 'OFFICER') return true;
			if (role === 'BORROWER') {
				return Boolean(resource?.borrowerId && resource.borrowerId === user.id);
			}
			return false;

		// Melihat peminjaman: ADMIN (semua), OFFICER (peminjaman/shift yang ditangani), BORROWER (miliknya)
		case 'loan:read':
			if (role === 'ADMIN') return true;
			if (role === 'OFFICER') {
				if (!resource) return true;
				return (
					resource.handledByOfficer === true ||
					resource.createdById === user.id ||
					resource.borrowerId === user.id
				);
			}
			if (role === 'BORROWER') {
				if (!resource) return true;
				return resource.borrowerId === user.id;
			}
			return false;

		// Membuat / konfirmasi serah terima: ADMIN, OFFICER, atau BORROWER (sebagai penerima/pemberi)
		case 'handover:create':
		case 'handover:confirm':
			if (role === 'ADMIN' || role === 'OFFICER') return true;
			if (role === 'BORROWER') {
				return (
					resource?.giverId === user.id ||
					resource?.receiverId === user.id ||
					resource?.borrowerId === user.id
				);
			}
			return false;

		// Buka / tutup shift milik sendiri: ADMIN dan OFFICER
		case 'shift:manage':
			return role === 'ADMIN' || role === 'OFFICER';

		// Tutup shift milik petugas lain / tutup shift darurat: Hanya ADMIN
		case 'shift:force-close':
		case 'shift:read_all':
			return role === 'ADMIN';

		// Membuat tiket perbaikan fisik barang: ADMIN dan OFFICER (melapor)
		// (`ticket:create` dipertahankan utuh; `maintenance:create` ditambahkan sebagai alias setara untuk M5/2A)
		case 'ticket:create':
		case 'maintenance:create':
		case 'department:lookup':
		case 'cmdb:read':
		case 'maintenance:read':
			return role === 'ADMIN' || role === 'OFFICER';

		// Mengubah status tiket perbaikan fisik, memulai/menyelesaikan & menetapkan hasil: Hanya ADMIN
		// (`ticket:manage` dipertahankan utuh; `maintenance:manage` ditambahkan sebagai alias setara)
		case 'ticket:manage':
		case 'maintenance:manage':
			return role === 'ADMIN';

		// Unduh PDF Berita Acara Serah Terima (Bagian 11.2 & 13)
		case 'handover:document':
			if (role === 'ADMIN') return true;
			if (role === 'OFFICER') {
				if (!resource) return true;
				return (
					resource.handledByOfficer === true ||
					resource.giverId === user.id ||
					resource.receiverId === user.id ||
					resource.createdById === user.id ||
					resource.borrowerId === user.id
				);
			}
			if (role === 'BORROWER') {
				return (
					resource?.giverId === user.id ||
					resource?.receiverId === user.id ||
					resource?.borrowerId === user.id
				);
			}
			return false;

		// Helpdesk Ticketing & Gangguan Massal (Tahap 2A)
		case 'helpdesk:category_manage':
		case 'outage:manage':
		case 'job:trigger':
		case 'notification:manage':
			return role === 'ADMIN';

		case 'helpdesk:create':
			if (role === 'ADMIN' || role === 'OFFICER') return true;
			if (role === 'BORROWER') {
				return !resource?.requesterId || resource.requesterId === user.id;
			}
			return false;

		case 'helpdesk:read':
			if (role === 'ADMIN' || role === 'OFFICER') return true;
			if (role === 'BORROWER') {
				if (!resource) return true;
				return Boolean(resource.requesterId && resource.requesterId === user.id);
			}
			return false;

		case 'helpdesk:work':
		case 'outage:read':
			return role === 'ADMIN' || role === 'OFFICER';

		case 'helpdesk:confirm_close':
			if (role === 'ADMIN') return true;
			return Boolean(resource?.requesterId && resource.requesterId === user.id);

		case 'outage:read_banner':
			return role === 'ADMIN' || role === 'OFFICER' || role === 'BORROWER';

		// Menetapkan status LOST / RETIRED: Hanya ADMIN (BR-11)
		case 'asset:set_terminal_status':
			return role === 'ADMIN';

		// Melihat peta, risiko, audit log, laporan penuh, cabut sesi: Hanya ADMIN
		case 'risk:read':
		case 'audit:read':
		case 'map:read':
		case 'report:read':
		case 'session:revoke':
			return role === 'ADMIN';

		default:
			return false;
	}
}

export function assertCan(
	user: PolicyUser | null | undefined,
	action: PolicyAction,
	resource?: PolicyResource
): asserts user is PolicyUser {
	if (!user || user.isActive === false) {
		throw new AppError('UNAUTHENTICATED', 'Sesi login tidak valid atau telah berakhir.');
	}
	if (!can(user, action, resource)) {
		throw new AppError('FORBIDDEN', 'Anda tidak memiliki hak akses untuk melakukan aksi ini.');
	}
}
