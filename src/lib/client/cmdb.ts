export { specs, wibDate } from '$lib/shared/specs';
export async function adminRequest(path: string, method = 'GET', body?: unknown) {
	const res = await fetch('/api/v1/' + path, {
		method,
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
		cache: 'no-store'
	});
	const result = await res.json();
	if (!res.ok) throw new Error(result.error?.message ?? 'Permintaan gagal.');
	return result;
}
export type Option = { id: string; code: string; name: string; isActive?: boolean };
export async function masterOptions(path: 'departments/lookup' | 'vendors') {
	const rows: Option[] = [];
	for (let page = 1; ; page++) {
		const result = await adminRequest(path + '?isActive=true&pageSize=100&page=' + page);
		rows.push(...result.items);
		if (page >= result.pagination.totalPages) return rows;
	}
}
