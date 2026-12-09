/**
 * Mengambil alamat IP klien secara aman melalui event.getClientAddress() SvelteKit
 * (yang menghormati ADDRESS_HEADER dan XFF_DEPTH pada adapter-node di belakang reverse proxy Caddy)
 * dengan fallback aman 'unknown' bila header alamat tidak tersedia atau gagal diparsing (#7).
 */
export function getSafeClientIp(
	event: { getClientAddress?: () => string } | null | undefined
): string {
	if (!event || typeof event.getClientAddress !== 'function') {
		return 'unknown';
	}
	try {
		const addr = event.getClientAddress();
		if (typeof addr === 'string' && addr.trim().length > 0) {
			return addr.trim();
		}
	} catch {
		// Fallback aman bila dipanggil pada konteks uji atau socket sudah terputus
	}
	return 'unknown';
}
