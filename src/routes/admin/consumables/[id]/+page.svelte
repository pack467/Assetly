<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import { adminRequest } from '$lib/client/cmdb';
	import {
		field,
		button,
		primary,
		card,
		badge,
		warning,
		labels,
		params,
		prefill,
		message,
		type Item
	} from '$lib/client/inventory';
	import StockTargets from '$lib/components/StockTargets.svelte';
	import InventoryPager from '$lib/components/InventoryPager.svelte';
	type Entry = {
		id: string;
		direction: string;
		quantity: number;
		note: string;
		actorName: string;
		balanceAfter: number;
		reversedById: string;
		reversalOfId: string;
		createdAt: string;
	} & Record<string, unknown>;
	let item = $state<Item>(),
		rows = $state<Entry[]>([]),
		current = $state(1),
		total = $state(1),
		error = $state(''),
		notice = $state(''),
		busy = $state(false),
		targets = $state<Record<string, string>>({}),
		filter = $state<Record<string, string>>({});
	let direction = $state('IN'),
		quantity = $state(1),
		note = $state(''),
		correction = $state<Entry>(),
		upgrade = $state(false),
		ramGb = $state<number>(),
		storageGb = $state<number>(),
		profile = $state<{ id: string; version: number; ramGb: number; storageGb: number }>();
	let opId = '',
		previous = '';
	const path = $derived('consumables/' + page.params.id);
	const needsTarget = $derived(
		correction ? !Object.keys(labels).some((k) => correction?.[k]) : direction === 'OUT'
	);
	async function load(n = 1) {
		const [a, b] = await Promise.all([
			adminRequest(path),
			adminRequest(path + '/transactions?' + params({ ...filter, page: n }))
		]);
		item = a.item;
		rows = b.items;
		current = n;
		total = b.pagination.totalPages;
	}
	async function run(f: () => Promise<void>) {
		if (busy) return;
		busy = true;
		error = '';
		notice = '';
		try {
			await f();
		} catch (e) {
			error = message(e);
		} finally {
			busy = false;
		}
	}
	async function save() {
		if (!item) return;
		const { version, name, sku, unit, isActive, minStock } = item;
		item = (await adminRequest(path, 'PATCH', { version, name, sku, unit, isActive, minStock }))
			.item;
		notice = 'Master tersimpan.';
	}
	async function spec() {
		profile = (await adminRequest('assets/' + targets.assetId + '/profile?view=technical')).profile;
		ramGb = profile?.ramGb;
		storageGb = profile?.storageGb;
		upgrade = true;
	}
	async function submit() {
		const url = correction
			? 'consumable-transactions/' + correction.id + '/reverse'
			: path + '/transactions';
		const change =
			upgrade && profile?.id === targets.assetId && !correction && direction === 'OUT' && profile
				? { version: profile.version, ramGb, storageGb }
				: undefined;
		const data = {
			...(needsTarget ? targets : {}),
			note: note.trim() || undefined,
			...(correction ? {} : { direction, quantity, upgrade: change })
		};
		const key = JSON.stringify([url, data]);
		if (previous !== key) {
			opId = crypto.randomUUID();
			previous = key;
		}
		const { transaction } = await adminRequest(url, 'POST', { ...data, clientOpId: opId });
		previous = '';
		correction = undefined;
		quantity = 1;
		note = '';
		upgrade = false;
		notice = 'Tercatat. Saldo setelah transaksi ' + transaction.balanceAfter + '.';
		await load();
	}
	function correct(t: Entry) {
		correction = t;
		note = '';
		targets = {};
		upgrade = false;
		document.getElementById('movement')?.scrollIntoView();
	}
	onMount(() => {
		targets = prefill(page.url.searchParams);
		filter = { ...targets };
		if (Object.keys(targets).length) direction = 'OUT';
		run(() => load());
	});
</script>

<div class="space-y-4 text-sm text-slate-800">
	<a class="font-semibold text-blue-700" href="/admin/consumables">← Semua persediaan</a>
	{#if error || notice}<p role="status" class={error ? warning : badge}>{error || notice}</p>{/if}
	{#if item}
		<header
			class="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-slate-900 p-5 text-white"
		>
			<div>
				<p class="font-mono text-xs text-slate-300">{item.sku}</p>
				<h1 class="text-xl font-bold">{item.name}</h1>
			</div>
			<div>
				<strong class="text-2xl">{item.stock} {item.unit}</strong>
				<p class="text-xs">
					Minimum {item.minStock} · {!item.isActive
						? 'Nonaktif'
						: item.lowStock
							? 'Menipis'
							: 'Tersedia'}
				</p>
			</div>
		</header>
		<details class={card}>
			<summary class="cursor-pointer font-semibold">Edit master</summary>
			<form
				class="grid items-end gap-3 sm:grid-cols-3"
				onsubmit={(e) => {
					e.preventDefault();
					run(save);
				}}
			>
				<label>SKU<input class={field} required bind:value={item.sku} /></label><label
					>Nama<input class={field} required bind:value={item.name} /></label
				><label>Satuan<input class={field} required bind:value={item.unit} /></label><label
					>Minimum<input
						class={field}
						type="number"
						min="0"
						required
						bind:value={item.minStock}
					/></label
				><label
					><input class="accent-blue-700" type="checkbox" bind:checked={item.isActive} /> Aktif</label
				><button type="submit" class={primary} disabled={busy}>Simpan master</button>
			</form>
		</details>
		<form
			id="movement"
			class={card}
			onsubmit={(e) => {
				e.preventDefault();
				run(submit);
			}}
		>
			{#if correction}<div class={warning}>
					Koreksi penuh {correction.direction} · {correction.quantity}
					{item.unit}. Periksa spesifikasi aset secara terpisah.
				</div>
				<button type="button" class={button} onclick={() => (correction = undefined)}
					>Batal koreksi</button
				>
			{:else}<h2 class="font-bold">Mutasi stok</h2>
				<div class="grid gap-3 sm:grid-cols-2">
					<label
						>Arah<select class={field} bind:value={direction}
							><option value="IN">Masuk</option><option value="OUT">Keluar</option></select
						></label
					>
					<label
						>Jumlah<input
							type="number"
							class={field}
							min="1"
							required
							bind:value={quantity}
						/></label
					>
				</div>{/if}
			{#if needsTarget}<p>Pilih setidaknya satu tujuan</p>
				<StockTargets read={adminRequest} bind:value={targets} />
				{#if targets.assetId && !correction}<button
						type="button"
						class={button}
						onclick={() => run(spec)}>Muat spesifikasi untuk upgrade</button
					>
					{#if upgrade && profile?.id === targets.assetId}
						<div class="flex flex-wrap items-end gap-3">
							<label
								>RAM baru (GB)<input
									class={field}
									type="number"
									min="1"
									bind:value={ramGb}
								/></label
							><label
								>Storage baru (GB)<input
									class={field}
									type="number"
									min="1"
									bind:value={storageGb}
								/></label
							><button type="button" class={button} onclick={() => (upgrade = false)}
								>Tanpa upgrade</button
							>
						</div>
					{/if}{/if}{/if}
			<label class="block"
				>{correction ? 'Alasan koreksi' : 'Catatan'}<input
					class={field}
					required={!!correction}
					maxlength="500"
					bind:value={note}
				/></label
			>
			<button type="submit" class={primary} disabled={busy}
				>{correction ? 'Konfirmasi koreksi' : 'Catat mutasi'}</button
			>
		</form>
		<section class={card}>
			<div class="flex items-center justify-between">
				<h2 class="font-bold">Jurnal stok</h2>
				<button
					type="button"
					class={button}
					onclick={() => {
						filter = { ...targets };
						run(() => load());
					}}>Filter sesuai tujuan</button
				><button
					type="button"
					class={button}
					onclick={() => {
						filter = {};
						run(() => load());
					}}>Semua</button
				>
			</div>
			<div class="overflow-x-auto">
				<table class="w-full text-left text-sm">
					<thead class="bg-slate-100"
						><tr
							>{#each ['Waktu', 'Petugas', 'Mutasi', 'Saldo', 'Tujuan / catatan', 'Koreksi'] as h (h)}<th
									class="p-3">{h}</th
								>{/each}</tr
						></thead
					>
					<tbody
						>{#each rows as t (t.id)}<tr class="border-b border-slate-200"
								><td class="p-3">{new Date(t.createdAt).toLocaleString('id-ID')}</td><td
									>{t.actorName}</td
								><td class="p-3"
									><span class={badge}>{t.direction === 'IN' ? '+' : '−'}{t.quantity}</span></td
								><td>{t.balanceAfter}</td><td class="max-w-xs break-words p-3"
									>{#each Object.entries(labels) as [k, l] (k)}{#if t[k]}<p
												class="text-xs text-slate-600"
												title={String(t[k])}
											>
												{l} · {String(t[k]).slice(0, 8)}
											</p>{/if}{/each}{t.note ?? ''}</td
								><td
									>{#if t.reversedById}Dikoreksi{:else if t.reversalOfId}Pembalik{:else}<button
											type="button"
											class={button}
											onclick={() => correct(t)}>Koreksi</button
										>{/if}</td
								></tr
							>{:else}<tr
								><td colspan="6" class="p-4 text-center text-slate-500">Belum ada mutasi.</td></tr
							>{/each}</tbody
					>
				</table>
			</div>
			<InventoryPager {current} {total} go={(n) => run(() => load(n))} />
		</section>
	{/if}
</div>
