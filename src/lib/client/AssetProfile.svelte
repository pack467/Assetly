<script lang="ts">
	import { onMount } from 'svelte';
	import { adminRequest, masterOptions, specs, wibDate, type Option } from './cmdb';
	let {
		asset,
		close,
		refresh
	}: {
		asset: { id: string; code: string; name: string };
		close: () => void;
		refresh: () => Promise<void>;
	} = $props();
	const path = $derived('assets/' + asset.id);
	const purchase = {
		purchasedAt: 'Tanggal beli',
		poNumber: 'Nomor PO',
		purchasePrice: 'Harga (IDR)',
		remoteProvider: 'Aplikasi remote',
		remoteId: 'ID remote'
	};
	const labels: Record<string, string> = {
		...specs,
		...purchase,
		departmentId: 'Departemen',
		supplierId: 'Pemasok'
	};
	type Change = {
		createdAt: string;
		before: Record<string, string>;
		after: Record<string, string>;
	};
	let history = $state<Change[]>([]),
		fields = $state<Record<string, string>>({}),
		original = $state<Record<string, string>>({}),
		version = $state(0),
		busy = $state(true),
		notice = $state(''),
		ready = $state(false),
		page = $state(1),
		pages = $state(1);
	let choices = $state<Record<string, Option[]>>({ departmentId: [], supplierId: [] });
	const inputClass =
		'mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm';
	async function loadHistory(n: number) {
		try {
			const data = await adminRequest(path + '/spec-history?page=' + n);
			history = data.items;
			page = n;
			pages = data.pagination.totalPages;
		} catch (e) {
			notice = String(e);
		}
	}
	async function load() {
		try {
			const [{ profile }, departments, vendors] = await Promise.all([
				adminRequest(path + '/profile'),
				masterOptions('departments/lookup'),
				masterOptions('vendors')
			]);
			choices = { departmentId: departments, supplierId: vendors };
			version = profile.version;
			original = Object.fromEntries(
				Object.keys(labels).map((k) => [
					k,
					k.endsWith('At') && profile[k] ? wibDate(profile[k]) : String(profile[k] ?? '')
				])
			);
			fields = { ...original };
			ready = true;
			await loadHistory(1);
		} catch (e) {
			notice = String(e);
		} finally {
			busy = false;
		}
	}
	async function save() {
		busy = true;
		try {
			const changes = Object.fromEntries(
				Object.entries(fields)
					.filter(([k, v]) => original[k] !== String(v ?? ''))
					.map(([k, v]) => [k, !v ? null : k.endsWith('Gb') ? Number(v) : v])
			);
			await adminRequest(path + '/profile', 'PATCH', { version, ...changes });
			notice = 'Profil berhasil disimpan.';
			await Promise.all([load(), refresh()]);
		} catch (e) {
			notice = String(e);
		} finally {
			busy = false;
		}
	}
	onMount(() => {
		void load();
	});
</script>

<section class="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
	<div class="flex justify-between gap-4">
		<h2 class="text-lg font-bold">{asset.code} · {asset.name}</h2>
		<button onclick={close}>Tutup</button>
	</div>
	<p role="status" class="my-2 text-sm">{notice}</p>
	{#if ready}
		<form
			onsubmit={(e) => {
				e.preventDefault();
				void save();
			}}
		>
			{#each [['Spesifikasi & garansi', Object.keys(specs), 'departmentId'], ['Pembelian & akses jarak jauh', Object.keys(purchase), 'supplierId']] as group (group[0])}
				{@const key = String(group[2])}
				<fieldset class="mb-5 grid gap-3 text-sm sm:grid-cols-2 xl:grid-cols-3" disabled={busy}>
					<legend class="mb-3 font-semibold">{group[0]}</legend>
					<label
						>{labels[key]}<select class={inputClass} bind:value={fields[key]}>
							<option value="">Tanpa pilihan</option>
							{#if original[key] && !choices[key].some((o) => o.id === original[key])}<option
									value={original[key]}>Nonaktif · pertahankan</option
								>{/if}
							{#each choices[key] as o (o.id)}<option value={o.id}>{o.code} · {o.name}</option
								>{/each}
						</select></label
					>
					{#each group[1] as k (k)}
						<label
							>{labels[k]}
							{#if k === 'remoteProvider'}<select class={inputClass} bind:value={fields[k]}
									><option value="">Tidak ada</option><option>RustDesk</option><option
										>AnyDesk</option
									></select
								>
							{:else if k.endsWith('At')}<input
									type="date"
									class={inputClass}
									bind:value={fields[k]}
								/>
							{:else}<input
									class={inputClass}
									placeholder={k === 'macAddress' ? 'AA:BB:CC:DD:EE:FF' : ''}
									inputmode={k.endsWith('Gb')
										? 'numeric'
										: k === 'purchasePrice'
											? 'decimal'
											: 'text'}
									bind:value={fields[k]}
								/>{/if}
						</label>
					{/each}
				</fieldset>
			{/each}
			<button class="rounded-lg bg-slate-900 px-4 py-2 text-sm text-white" disabled={busy}
				>Simpan profil</button
			>
		</form>
		<h3 class="mt-6 border-t border-slate-200 pt-4 font-semibold">Riwayat spesifikasi</h3>
		{#each history as h (h.after.version)}
			<div class="mt-3 text-sm">
				<strong>{new Date(h.createdAt).toLocaleString('id-ID')} · v{h.after.version}</strong>
				{#each Object.keys(h.after).filter((k) => k !== 'version') as k (k)}
					<p class="break-words">{labels[k]} · {h.before[k] ?? '—'} → {h.after[k] ?? '—'}</p>
				{/each}
			</div>
		{:else}<p class="text-sm text-slate-500">Belum ada perubahan teknis.</p>{/each}
		{#if pages > 1}<button disabled={page === 1} onclick={() => loadHistory(page - 1)}
				>Sebelumnya</button
			>
			{page}/{pages}
			<button disabled={page === pages} onclick={() => loadHistory(page + 1)}>Berikutnya</button
			>{/if}
	{:else if busy}Memuat profil…{/if}
</section>
