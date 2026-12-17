<script lang="ts">
	import { onMount } from 'svelte';
	import { adminRequest, type Option } from './cmdb';
	let { vendor = false }: { vendor?: boolean } = $props();
	const title = $derived(vendor ? 'Vendor' : 'Departemen');
	const path = $derived(vendor ? 'vendors' : 'departments');
	const contacts = {
		serviceContact: 'Kontak layanan',
		phone: 'Telepon',
		email: 'Email',
		address: 'Alamat'
	};
	type Row = Option & Record<string, string | boolean | null | undefined>;
	let items = $state<Row[]>([]),
		draft = $state<Record<string, string>>({}),
		id = $state(''),
		active = $state(true),
		search = $state(''),
		page = $state(1),
		pages = $state(1),
		message = $state(''),
		busy = $state(false);
	const fields = $derived({ code: 'Kode', name: 'Nama', ...(vendor ? contacts : {}) });
	function edit(row?: Row) {
		id = row?.id ?? '';
		active = row?.isActive ?? true;
		draft = Object.fromEntries(Object.keys(fields).map((k) => [k, String(row?.[k] ?? '')]));
	}
	async function load(n = 1) {
		try {
			const data = await adminRequest(
				path + '?page=' + n + '&search=' + encodeURIComponent(search)
			);
			items = data.items;
			pages = data.pagination.totalPages;
			page = n;
		} catch (e) {
			message = String(e);
		}
	}
	async function save() {
		busy = true;
		try {
			const body = Object.fromEntries(Object.entries(draft).map(([k, v]) => [k, v.trim() || null]));
			await adminRequest(path + (id ? '/' + id : ''), id ? 'PATCH' : 'POST', {
				...body,
				isActive: active
			});
			message = title + ' berhasil disimpan.';
			edit();
			await load(page);
		} catch (e) {
			message = String(e);
		} finally {
			busy = false;
		}
	}
	onMount(() => {
		edit();
		void load();
	});
</script>

<h1 class="text-2xl font-bold">Master {title}</h1>
<p class="mt-1 text-sm text-slate-600">
	Data nonaktif tetap tersimpan di riwayat dan tidak tersedia untuk penautan baru.
</p>
<p class="my-3 text-sm font-medium" role="status">{message}</p>
<div class="grid items-start gap-5 lg:grid-cols-[20rem_1fr]">
	<form
		class="grid gap-4 rounded-xl border border-slate-200 bg-white p-5 text-sm"
		onsubmit={(e) => {
			e.preventDefault();
			void save();
		}}
	>
		<h2 class="font-bold">{id ? 'Ubah' : 'Tambah'} {title}</h2>
		{#each Object.entries(fields) as [k, label] (k)}
			<label
				>{label}<input
					class="mt-1 block w-full rounded-lg border border-slate-300 p-2"
					required={k === 'name' || k === 'code'}
					maxlength={k === 'address' ? 500 : k === 'code' ? 40 : 160}
					type={k === 'email' ? 'email' : 'text'}
					bind:value={draft[k]}
				/></label
			>
		{/each}
		<label><input type="checkbox" bind:checked={active} /> Aktif</label>
		<button class="rounded-lg bg-slate-900 p-2 text-white" disabled={busy}>Simpan {title}</button>
		{#if id}<button type="button" onclick={() => edit()}>Batal</button>{/if}
	</form>
	<section class="rounded-xl border border-slate-200 bg-white p-5 text-sm">
		<form
			class="flex gap-3"
			onsubmit={(e) => {
				e.preventDefault();
				void load();
			}}
		>
			<input
				class="min-w-0 flex-1 rounded-lg border border-slate-300 p-2"
				aria-label="Cari kode atau nama"
				placeholder="Kode atau nama"
				bind:value={search}
			/><button class="rounded-lg bg-slate-100 px-4">Cari</button>
		</form>
		{#each items as row (row.id)}
			<div class="flex items-center justify-between gap-2 border-b border-slate-100 py-4">
				<div>
					<strong>{row.code} · {row.name}</strong>
					<div class="text-slate-500">
						{row.isActive ? 'Aktif' : 'Nonaktif'}
						{vendor ? (row.serviceContact ?? '') : ''}
					</div>
				</div>
				<button class="underline" onclick={() => edit(row)}>Ubah</button>
			</div>
		{:else}<p class="py-5">Belum ada data yang sesuai.</p>{/each}
		<div class="mt-4 flex justify-between">
			<button disabled={page === 1} onclick={() => load(page - 1)}>Sebelumnya</button>{page} / {pages}<button
				disabled={page >= pages}
				onclick={() => load(page + 1)}>Berikutnya</button
			>
		</div>
	</section>
</div>
