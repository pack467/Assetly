export const RoleLabels = {
	ADMIN: 'Admin',
	OFFICER: 'Petugas',
	BORROWER: 'Peminjam'
} as const;

export const AssetStatusLabels = {
	AVAILABLE: 'Tersedia',
	PENDING_APPROVAL: 'Menunggu persetujuan',
	BORROWED: 'Dipinjam',
	ASSIGNED: 'Dialokasikan Tetap',
	DAMAGED: 'Rusak',
	IN_MAINTENANCE: 'Dalam perbaikan',
	LOST: 'Hilang',
	RETIRED: 'Afkir'
} as const;

export const CustodyStateLabels = {
	WITH_EMPLOYEE: 'Dipegang Karyawan',
	IN_SERVICE: 'Sedang Diservis IT',
	READY_FOR_HANDOFF: 'Selesai Servis (Siap Serah Ulang)',
	CLOSED: 'Ditutup'
} as const;

export const CustodyEndLabels = {
	RETURNED: 'Dikembalikan Fisik',
	LOST: 'Hilang (Keputusan Admin)',
	RETIRED: 'Afkir (Keputusan Admin)'
} as const;

export const CustodyEventKindLabels = {
	ISSUE: 'Serah Awal (BAST-S)',
	RETURN: 'Penarikan / Pengembalian (BAST-K)',
	SERVICE_IN: 'Diterima IT untuk Servis',
	SERVICE_OUT: 'Diserahkan Ulang Pascaservis',
	LOST: 'Penutupan Kehilangan',
	RETIRED: 'Penutupan Afkir'
} as const;

export const RiskLevelLabels = {
	NORMAL: 'Normal',
	NEEDS_REVIEW: 'Perlu dicek',
	SUSPICIOUS: 'Mencurigakan'
} as const;

export const LoanStatusLabels = {
	ACTIVE: 'Aktif',
	COMPLETED: 'Selesai',
	PENDING_APPROVAL: 'Menunggu persetujuan',
	REJECTED: 'Ditolak',
	CANCELLED: 'Dibatalkan'
} as const;

export const MaintenanceKindLabels = {
	REPAIR: 'Perbaikan Kerusakan',
	PERIODIC: 'Perawatan Berkala'
} as const;

export const MaintenanceStatusLabels = {
	OPEN: 'Menunggu Pengerjaan',
	IN_PROGRESS: 'Sedang Diperbaiki',
	DONE: 'Selesai'
} as const;

export const MaintenanceHandlerLabels = {
	INTERNAL: 'Teknisi Internal',
	VENDOR: 'Vendor Eksternal'
} as const;

export const MaintenanceOutcomeLabels = {
	REPAIRED: 'Selesai Diperbaiki (Tersedia)',
	RETIRED: 'Tidak Dapat Diperbaiki (Afkir)'
} as const;

export const MaintenancePriorityLabels: Record<number, string> = {
	1: 'Tinggi',
	2: 'Sedang',
	3: 'Rendah'
};

export const SupportTicketTypeLabels = {
	INCIDENT: 'Gangguan / Insiden',
	SERVICE_REQUEST: 'Permintaan Layanan'
} as const;

export const SupportTicketStatusLabels = {
	NEW: 'Baru Masuk',
	IN_PROGRESS: 'Sedang Dikerjakan',
	ON_HOLD: 'Menunggu / Tertunda',
	SOLVED: 'Diselesaikan Teknisi',
	CLOSED: 'Ditutup',
	CANCELLED: 'Dibatalkan'
} as const;

export const SupportTicketSourceLabels = {
	WEB_PORTAL: 'Portal Web',
	MOBILE_APP: 'Aplikasi HP',
	QUICK_QR: 'QR Lapor Cepat',
	ON_BEHALF: 'Dicatat Petugas IT'
} as const;

export const SupportTicketPriorityLabels: Record<number, string> = {
	1: 'Urgent / Tinggi',
	2: 'Normal',
	3: 'Rendah'
};

export const TicketTaskStatusLabels = {
	TODO: 'Belum Dikerjakan',
	IN_PROGRESS: 'Sedang Dikerjakan',
	DONE: 'Selesai',
	SKIPPED: 'Dilewati'
} as const;

export const OutageSeverityLabels = {
	INFO: 'Informasi',
	DEGRADED: 'Penurunan Layanan',
	MAJOR_OUTAGE: 'Gangguan Besar'
} as const;

export const OutageStatusLabels = {
	ACTIVE: 'Sedang Terjadi',
	RESOLVED: 'Telah Pulih'
} as const;

export type AssetStatusKey = keyof typeof AssetStatusLabels;
export type AdminSpecialAssetStatusKey = 'LOST' | 'RETIRED' | 'AVAILABLE';

const ALLOWED_ASSET_TRANSITIONS: Record<AssetStatusKey, readonly AssetStatusKey[]> = {
	AVAILABLE: ['PENDING_APPROVAL', 'BORROWED', 'ASSIGNED', 'IN_MAINTENANCE', 'LOST'],
	PENDING_APPROVAL: ['BORROWED', 'AVAILABLE'],
	BORROWED: ['AVAILABLE', 'DAMAGED', 'LOST'],
	ASSIGNED: ['AVAILABLE', 'DAMAGED', 'IN_MAINTENANCE', 'LOST'],
	DAMAGED: ['IN_MAINTENANCE', 'AVAILABLE', 'RETIRED', 'LOST'],
	IN_MAINTENANCE: ['AVAILABLE', 'ASSIGNED', 'RETIRED'],
	LOST: ['AVAILABLE'],
	RETIRED: []
};

/**
 * Transisi status khusus manual oleh Admin melalui endpoint POST /api/v1/assets/{id}/status (Bagian 5.3, K-04, & 2C K1).
 * Transisi BORROWED -> AVAILABLE wajib melalui pengembalian berfoto (returnLoanItem),
 * PENDING_APPROVAL -> AVAILABLE wajib melalui penolakan persetujuan (rejectLoan),
 * dan ASSIGNED wajib melalui alur custody resmi (return / lost / maintenance) tanpa bypass.
 */
const ALLOWED_ADMIN_SPECIAL_STATUS_TRANSITIONS: Record<
	AssetStatusKey,
	readonly AdminSpecialAssetStatusKey[]
> = {
	AVAILABLE: ['LOST'],
	PENDING_APPROVAL: [],
	BORROWED: ['LOST'],
	ASSIGNED: [],
	DAMAGED: ['AVAILABLE', 'RETIRED', 'LOST'],
	IN_MAINTENANCE: ['AVAILABLE', 'RETIRED'],
	LOST: ['AVAILABLE'],
	RETIRED: []
};

export function isValidAssetStatusTransition(from: AssetStatusKey, to: AssetStatusKey): boolean {
	return ALLOWED_ASSET_TRANSITIONS[from]?.includes(to) ?? false;
}

export function getAllowedAdminSpecialStatusTargets(
	from: AssetStatusKey
): readonly AdminSpecialAssetStatusKey[] {
	return ALLOWED_ADMIN_SPECIAL_STATUS_TRANSITIONS[from] ?? [];
}

export function isValidAdminSpecialStatusTransition(
	from: AssetStatusKey,
	to: AdminSpecialAssetStatusKey
): boolean {
	return getAllowedAdminSpecialStatusTargets(from).includes(to);
}
