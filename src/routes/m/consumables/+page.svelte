<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import { mobileApi } from '$lib/client/api';
	import {
		field,
		button,
		primary,
		card,
		badge,
		warning,
		params,
		prefill,
		message,
		mobileResult,
		offlineMessage,
		type Item
	} from '$lib/client/inventory';
	import StockTargets from '$lib/components/StockTargets.svelte';
	import InventoryPager from '$lib/components/InventoryPager.svelte';
	let online = $state(true),
		busy = $state(false),
		error = $state(''),
		notice = $state(''),
		current = $state(1),
		total = $state(1),
		search = $state(''),
		rows = $state<Item[]>([]),
		selected = $state<Item>(),
		targets = $state<Record<string, string>>({}),
		quantity = $state(1),
		note = $state('');
	let pending = $state<{ id: string; body: Record<string, unknown> }>();
	async function read(path: string) {
		return mobileResult(await mobileApi.get('/api/v1/' + path));
	}
	async function load(n = 1) {
		if (!online) return;
		busy = true;
		error = '';
		try {
			const data = await read(
				'consumables?' + params({ isActive: true, search: search.trim(), page: n })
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
	async function send() {
		if (!online || !selected || busy) return;
		if (!Object.values(targets).length) {
			error = 'Pilih minimal satu tujuan.';
			return;
		}
		pending ??= {
			id: selected.id,
			body: {
				direction: 'OUT',
				quantity,
				note: note.trim() || undefined,
				...targets,
				clientOpId: crypto.randomUUID()
			}
		};
		busy = true;
		error = '';
		notice = '';
		try {
			const response = await mobileApi.post(
				'/api/v1/consumables/' + pending.id + '/transactions',
				pending.body
			);
			if ([400, 403, 404, 409, 422].includes(response.status)) pending = undefined;
			const result = await mobileResult(response);
			notice =
				selected.sku +
				' tercatat. Saldo setelah transaksi ' +
				result.transaction.balanceAfter +
				' ' +
				selected.unit +
				'.';
			pending = undefined;
			selected = undefined;
			quantity = 1;
			note = '';
			await load(current);
		} catch (e) {
			error = message(e);
		} finally {
			busy = false;
		}
	}
	onMount(() => {
		online = navigator.onLine;
		targets = prefill(page.url.searchParams);
		load();
	});
</script>

<svelte:window
	onoffline={() => (online = false)}
	ononline={() => {
		online = true;
		if (!pending) load();
	}}
/>
<div class="space-y-4 text-sm text-slate-800">
	<header>
		<p class="text-xs font-bold uppercase tracking-widest text-blue-700">Persediaan IT</p>
		<h1 class="text-xl font-bold">Pengeluaran stok</h1>
	</header>
	{#if !online || error || notice}<p role="status" class={!online || error ? warning : badge}>
			{!online ? offlineMessage : error || notice}
		</p>{/if}
	{#if selected}
		<form
			class={card}
			onsubmit={(e) => {
				e.preventDefault();
				send();
			}}
		>
			<h2 class="font-semibold">{selected.name} · {selected.sku}</h2>
			<p class={badge}>Tersedia {selected.stock} {selected.unit}</p>
			<fieldset class="space-y-3" disabled={!online || busy || !!pending}>
				<label class="block"
					>Jumlah keluar<input
						type="number"
						min="1"
						required
						class={field}
						bind:value={quantity}
					/></label
				>
				<StockTargets {read} bind:value={targets} />
				<label class="block">Catatan<input class={field} maxlength="500" bind:value={note} /></label
				>
			</fieldset>
			{#if pending}<p class={warning}>
					Hasil belum pasti. Coba lagi dengan ID transaksi yang sama.
				</p>{:else}<button class={button} type="button" onclick={() => (selected = undefined)}
					>Kembali</button
				>{/if}
			<button type="submit" class={primary + ' w-full'} disabled={busy || !online}
				>{pending ? 'Coba kirim lagi' : 'Catat pengeluaran'}</button
			>
		</form>
	{:else}
		<form
			class="flex gap-2"
			onsubmit={(e) => {
				e.preventDefault();
				load();
			}}
		>
			<input
				class={field}
				aria-label="Cari barang"
				placeholder="SKU atau nama"
				bind:value={search}
			/><button type="submit" class={primary} disabled={!online || busy}>Cari</button>
		</form>
		{#each rows as r (r.id)}
			<button
				type="button"
				class={card + ' block w-full text-left active:bg-blue-50'}
				disabled={!online || busy || !r.stock}
				onclick={() => {
					selected = r;
					notice = '';
					error = '';
				}}
				><span class="flex flex-wrap items-center justify-between gap-2"
					><strong>{r.name}</strong><span class={r.lowStock ? warning : badge}
						>{r.stock} {r.unit}</span
					></span
				><span class="font-mono text-xs text-slate-500">{r.sku}</span></button
			>
		{:else}<p>{!online ? '' : busy ? 'Memuat…' : 'Tidak ada barang yang cocok.'}</p>{/each}
		<InventoryPager {current} {total} go={load} />
	{/if}
</div>
