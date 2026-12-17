<script lang="ts">
	import './licenses.css';
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { adminRequest, type Option } from '$lib/client/cmdb';
	import { kinds, windows } from '$lib/shared/schemas/license';
	import ContractForm from './ContractForm.svelte';
	let creating = $state(false),
		kind = $state(''),
		vendorId = $state(''),
		isActive = $state(''),
		period = $state(''),
		error = $state(''),
		busy = $state(false);
	let vendors = $state<Option[]>([]),
		items = $state<
			{
				id: string;
				name: string;
				code: string;
				kind: string;
				vendor: Option | null;
				expiresOn: string | null;
				used: number;
				seatLimit: number | null;
				isActive: boolean;
			}[]
		>([]);
	let page = $state(1),
		pages = $state(0),
		total = $state(0);
	async function load(n = 1) {
		busy = true;
		error = '';
		try {
			const params = new URLSearchParams({ page: String(n) });
			for (const [key, v] of Object.entries({ kind, vendorId, isActive, window: period }))
				if (v) params.set(key, v);
			const data = await adminRequest('license-contracts?' + params);
			items = data.items;
			pages = data.pagination.totalPages;
			total = data.pagination.total;
			page = n;
		} catch (e) {
			error = String(e);
		} finally {
			busy = false;
		}
	}
	onMount(() => {
		period = new URLSearchParams(location.search).get('window') ?? '';
		if (period) isActive = 'true';
		void load();
		void (async () => {
			try {
				for (let n = 1; ; n++) {
					const res = await adminRequest('vendors?pageSize=100&page=' + n);
					vendors.push(...res.items);
					if (n >= res.pagination.totalPages) break;
				}
			} catch (e) {
				error = String(e);
			}
		})();
	});
</script>

<div class="licenses">
	<div class="bar justify-between">
		<h1>Lisensi & kontrak</h1>
		<button class="primary" onclick={() => (creating = !creating)}
			>{creating ? 'Tutup formulir' : '+ Tambah kontrak'}</button
		>
	</div>
	{#if creating}<ContractForm {vendors} saved={(id) => goto('/admin/licenses/' + id)} />{/if}
	<section>
		<form
			onsubmit={(e) => {
				e.preventDefault();
				void load();
			}}
		>
			<label
				>Jenis<select bind:value={kind}
					><option value="">Semua</option>{#each kinds as k (k)}<option>{k}</option>{/each}</select
				></label
			>
			<label
				>Vendor<select bind:value={vendorId}
					><option value="">Semua</option>{#each vendors as v (v.id)}<option value={v.id}
							>{v.name}</option
						>{/each}</select
				></label
			>
			<label
				>Status<select bind:value={isActive}
					><option value="">Semua</option><option value="true">Aktif</option><option value="false"
						>Nonaktif</option
					></select
				></label
			>
			<label
				>Jatuh tempo WIB<select bind:value={period}
					><option value="">Semua</option>{#each windows as w, i (w)}<option value={w}
							>{[
								'15–30 hari',
								'8–14 hari',
								'1–7 hari',
								'Hari ini',
								'Kedaluwarsa',
								'Lebih dari 30 hari',
								'Tanpa batas'
							][i]}</option
						>{/each}</select
				></label
			>
			<button disabled={busy}>Terapkan</button>
		</form>
		{#if error}<div role="alert">{error}</div>{/if}
		<table>
			<thead
				><tr
					><th>Kontrak</th><th>Jenis</th><th>Vendor</th><th>Status</th><th>Berakhir</th><th
						>Seat terpakai</th
					></tr
				></thead
			><tbody>
				{#each items as item (item.id)}<tr
						><td><a href={'/admin/licenses/' + item.id}>{item.code} · {item.name}</a></td><td
							>{item.kind}</td
						><td>{item.vendor?.name ?? '—'}</td><td>{item.isActive ? 'Aktif' : 'Nonaktif'}</td><td
							>{item.expiresOn ?? 'Tanpa batas'}</td
						><td>{item.seatLimit ? item.used + ' / ' + item.seatLimit : '—'}</td></tr
					>
				{:else}<tr><td colspan="6">{busy ? 'Memuat…' : 'Tidak ada kontrak.'}</td></tr>{/each}
			</tbody>
		</table>
		<div class="bar">
			<button disabled={busy || page <= 1} onclick={() => load(page - 1)}>Sebelumnya</button><span
				>{total} kontrak · Halaman {page}</span
			><button disabled={busy || page >= pages} onclick={() => load(page + 1)}>Berikutnya</button>
		</div>
	</section>
</div>
