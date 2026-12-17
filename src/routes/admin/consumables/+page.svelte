<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import { adminRequest } from '$lib/client/cmdb';
	import {
		field,
		primary,
		card,
		badge,
		warning,
		params,
		prefill,
		message,
		type Item
	} from '$lib/client/inventory';
	import StockTargets from '$lib/components/StockTargets.svelte';
	import InventoryPager from '$lib/components/InventoryPager.svelte';
	let rows = $state<Item[]>([]),
		search = $state(''),
		low = $state(false),
		targets = $state<Record<string, string>>({}),
		current = $state(1),
		total = $state(1),
		error = $state(''),
		busy = $state(false);
	let sku = $state(''),
		name = $state(''),
		unit = $state('unit'),
		minStock = $state(0);
	async function load(n = 1) {
		busy = true;
		error = '';
		try {
			const data = await adminRequest(
				'consumables?' +
					params({ ...targets, page: n, search: search.trim(), lowStock: low || undefined })
			);
			rows = data.items;
			current = n;
			total = data.pagination.totalPages;
		} catch (e) {
			error = message(e);
		} finally {
			busy = false;
		}
	}
	async function create() {
		busy = true;
		error = '';
		try {
			const { item } = await adminRequest('consumables', 'POST', { name, sku, unit, minStock });
			window.location.assign('/admin/consumables/' + item.id);
		} catch (e) {
			error = message(e);
			busy = false;
		}
	}
	onMount(() => {
		targets = prefill(page.url.searchParams);
		low = page.url.searchParams.get('lowStock') === 'true';
		load();
	});
</script>

<div class="space-y-5 text-sm text-slate-800">
	<header>
		<p class="text-xs font-bold uppercase tracking-widest text-blue-700">Persediaan IT</p>
		<h1 class="mt-1 text-2xl font-bold">Consumables & sparepart</h1>
	</header>
	<details class={card}>
		<summary class="cursor-pointer font-semibold text-blue-800">+ Tambah SKU</summary>
		<form
			class="grid items-end gap-3 md:grid-cols-5"
			onsubmit={(e) => {
				e.preventDefault();
				create();
			}}
		>
			<label>SKU<input class={field} required bind:value={sku} /></label><label
				>Nama barang<input class={field} required bind:value={name} /></label
			><label>Satuan<input class={field} required bind:value={unit} /></label><label
				>Stok minimum<input
					class={field}
					type="number"
					min="0"
					required
					bind:value={minStock}
				/></label
			>
			<button class={primary} disabled={busy} type="submit">Buat SKU</button>
		</form>
		<p>Saldo awal dicatat lewat stok masuk.</p>
	</details>
	<section class={card}>
		<form
			class="flex flex-wrap items-center gap-3"
			onsubmit={(e) => {
				e.preventDefault();
				load();
			}}
		>
			<input
				class={field + ' flex-1'}
				placeholder="Cari SKU atau nama"
				aria-label="Cari SKU"
				bind:value={search}
			/><label
				><input type="checkbox" class="mr-1 accent-blue-700" bind:checked={low} /> Stok menipis</label
			><button type="submit" class={primary} disabled={busy}>Terapkan filter</button>
		</form>
		<StockTargets read={adminRequest} bind:value={targets} />
		{#if error}<p class={warning} role="alert">{error}</p>{/if}
		{#each rows as r (r.id)}
			<a
				href={'/admin/consumables/' + r.id + '?' + params(targets)}
				class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 p-4 hover:border-blue-400"
			>
				<div>
					<strong class="text-blue-800">{r.name}</strong>
					<div class="font-mono text-xs text-slate-500">{r.sku}</div>
				</div>
				<div class="flex items-center gap-4">
					<span class={r.lowStock ? warning : badge}
						>{!r.isActive ? 'Nonaktif' : r.lowStock ? 'Menipis' : 'Tersedia'}</span
					>
					<div class="text-right">
						<strong>{r.stock} {r.unit}</strong>
						<p class="text-xs text-slate-500">Minimum {r.minStock}</p>
					</div>
					→
				</div></a
			>
		{:else}<p class="py-5 text-center text-slate-500">
				{busy ? 'Memuat…' : 'Tidak ada SKU yang cocok.'}
			</p>{/each}
		<InventoryPager {current} {total} go={load} />
	</section>
</div>
