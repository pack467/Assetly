export const card = 'space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-xs sm:p-5';
export const field =
	'w-full min-w-0 rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm text-slate-900 focus:border-blue-500 focus:ring-2 focus:ring-blue-100 disabled:bg-slate-100';
export const button =
	'inline-flex items-center justify-center rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-sm font-semibold text-blue-800 hover:bg-blue-50 disabled:opacity-50';
export const primary =
	'inline-flex items-center justify-center rounded-lg border border-blue-800 bg-blue-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50';
export const badge =
	'inline-block rounded-full bg-teal-50 px-2.5 py-1 text-xs font-semibold text-teal-800';
export const warning =
	'rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950';
export const labels: Record<string, string> = {
	supportTicketId: 'Helpdesk',
	maintenanceTicketId: 'Servis',
	assetId: 'Aset',
	departmentId: 'Departemen',
	recipientUserId: 'Penerima'
};
export function prefill(query: URLSearchParams) {
	return Object.fromEntries([...query].filter(([k, v]) => Object.hasOwn(labels, k) && v));
}
export function params(values: Record<string, unknown>) {
	return new URLSearchParams(
		Object.entries(values)
			.filter(([, v]) => v !== undefined && v !== null && v !== '')
			.map(([k, v]) => [k, String(v)])
	).toString();
}
export type Item = {
	id: string;
	name: string;
	sku: string;
	stock: number;
	minStock: number;
	unit: string;
	version: number;
	isActive: boolean;
	lowStock: boolean;
};
export type Reader = (
	path: string
) => Promise<{ items: unknown[]; requesterUsers?: unknown[]; pagination?: { totalPages: number } }>;
export const offlineMessage = 'Butuh koneksi internet. Sambungkan kembali lalu coba lagi.';
export async function mobileResult(response: Response) {
	const data = await response.json();
	if (!response.ok) throw new Error(data.error?.message ?? 'Permintaan gagal.');
	return data;
}
export const message = (e: unknown) =>
	e instanceof Error && !(e instanceof TypeError) ? e.message : offlineMessage;
