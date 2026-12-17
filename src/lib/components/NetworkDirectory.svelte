<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import {
		field,
		button,
		primary,
		card,
		badge,
		warning,
		params,
		message,
		offlineMessage,
		type Reader
	} from '$lib/client/inventory';
	import InventoryPager from './InventoryPager.svelte';
	import StockTargets from './StockTargets.svelte';
	type Subnet = {
		id: string;
		name: string;
		cidr: string;
		gateway: string | null;
		vlanId: number | null;
		isActive: boolean;
	};
	type Allocation = {
		id: string;
		subnetId: string;
		label: string;
		ipAddress: string;
		deviceType: string;
		ssid: string | null;
		portNote: string | null;
		channel: number | null;
		nvrRef: string | null;
		locationId: string | null;
		assetId: string | null;
		assetCode?: string;
		locationName?: string;
		releasedAt: string | null;
		subnet: Subnet;
	};
	let {
		read,
		write
	}: { read: Reader; write?: (path: string, method: string, body: unknown) => Promise<unknown> } =
		$props();
	const types = [
		'SERVER',
		'ROUTER',
		'SWITCH',
		'AP',
		'PRINTER',
		'CCTV',
		'FINGERPRINT',
		'NVR',
		'PABX',
		'OTHER'
	];
	let networks = $state<Subnet[]>([]),
		rows = $state<Allocation[]>([]),
		locations = $state<{ id: string; name: string }[]>([]),
		free = $state<string[]>([]);
	let online = $state(true),
		busy = $state(false),
		error = $state(''),
		notice = $state('');
	let networkSearch = $state(''),
		search = $state(''),
		deviceType = $state(''),
		locationId = $state(''),
		assetId = $state(''),
		vlanId = $state<number>(),
		released = $state(false);
	let current = $state(1),
		total = $state(1),
		subPage = $state(1),
		subTotal = $state(1),
		selected = $state<Subnet>();
	const blankSubnet = (): Subnet => ({
		id: '',
		name: '',
		cidr: '',
		vlanId: null,
		gateway: null,
		isActive: true
	});
	let edit = $state<Subnet>(),
		entry = $state<Omit<Allocation, 'subnet' | 'assetId' | 'releasedAt'>>(),
		assets = $state<Record<string, string>>({});
	async function run(f: () => Promise<void>) {
		if (busy || !online) return;
		busy = true;
		notice = '';
		error = '';
		try {
			await f();
		} catch (e) {
			error = message(e);
		} finally {
			busy = false;
		}
	}
	async function loadNetworks(n = 1) {
		const result = await read(
			'network/subnets?' +
				params({
					search: networkSearch.trim(),
					page: n,
					pageSize: 8,
					isActive: write ? undefined : true
				})
		);
		networks = result.items as Subnet[];
		subPage = n;
		subTotal = result.pagination!.totalPages;
	}
	async function load(n = 1) {
		const result = await read(
			'network/allocations?' +
				params({
					search: search.trim(),
					deviceType,
					locationId,
					assetId,
					vlanId,
					released,
					subnetId: selected?.id,
					page: n
				})
		);
		rows = result.items as Allocation[];
		current = n;
		total = result.pagination!.totalPages;
	}
	async function suggestions() {
		free = [];
		if (selected?.isActive)
			free = (await read('network/subnets/' + selected.id + '/free-ips?limit=8')).items as string[];
	}
	async function select(s?: Subnet) {
		selected = s;
		entry = undefined;
		edit = undefined;
		await suggestions();
		await load();
	}
	function init() {
		run(async () => {
			locations = (await read('locations?onlyActive=true')).items as typeof locations;
			await loadNetworks();
			await load();
			await suggestions();
		});
	}
	onMount(() => {
		assetId = page.url.searchParams.get('assetId') ?? '';
		online = navigator.onLine;
		init();
	});
	async function saveNetwork() {
		if (!edit || !write) return;
		const { id, cidr, name, gateway, vlanId, isActive } = edit;
		await write('network/subnets' + (id ? '/' + id : ''), id ? 'PATCH' : 'POST', {
			cidr,
			name,
			gateway: gateway || null,
			vlanId: vlanId ?? null,
			isActive
		});
		networkSearch = '';
		await loadNetworks();
		await select();
		notice = 'Subnet tersimpan.';
	}
	function begin(row?: Allocation, ipAddress = '') {
		if (!write) return;
		assets = row?.assetId ? { assetId: row.assetId } : {};
		entry = row
			? { ...row }
			: {
					id: '',
					label: '',
					deviceType: 'SERVER',
					ipAddress,
					subnetId: selected?.id ?? '',
					locationId: null,
					portNote: null,
					ssid: null,
					nvrRef: null,
					channel: null
				};
		setTimeout(() => document.getElementById('ip-form')?.scrollIntoView({ block: 'center' }), 0);
	}
	async function saveEntry() {
		if (!entry || !write) return;
		const {
			id,
			ipAddress,
			subnetId,
			deviceType,
			label,
			portNote,
			ssid,
			nvrRef,
			channel,
			locationId
		} = entry;
		await write('network/allocations' + (id ? '/' + id : ''), id ? 'PATCH' : 'POST', {
			subnetId,
			ipAddress,
			deviceType,
			label,
			assetId: assets.assetId || null,
			locationId: locationId || null,
			portNote: (['AP', 'ROUTER', 'SWITCH'].includes(deviceType) && portNote) || null,
			ssid: (deviceType === 'AP' && ssid) || null,
			nvrRef: (deviceType === 'CCTV' && nvrRef) || null,
			channel: deviceType === 'CCTV' ? (channel ?? null) : null
		});
		entry = undefined;
		await suggestions();
		await load();
		notice = 'Alokasi tersimpan.';
	}
	async function release(row: Allocation) {
		if (!write || !confirm('Lepaskan ' + row.ipAddress + ' agar dapat digunakan lagi?')) return;
		await write('network/allocations/' + row.id + '/release', 'POST', {});
		entry = undefined;
		await suggestions();
		await load();
		notice = 'IP telah dilepas.';
	}
</script>

<svelte:window
	onoffline={() => (online = false)}
	ononline={() => {
		online = true;
		init();
	}}
/>
<div class="space-y-4 text-sm text-slate-800">
	<header class="flex flex-wrap items-center justify-between gap-3">
		<div>
			<p class="text-xs font-bold uppercase tracking-widest text-blue-700">IPAM · IPv4</p>
			<h1 class="text-2xl font-bold">Subnet & perangkat</h1>
		</div>
		{#if write}<button type="button" class={primary} onclick={() => (edit = blankSubnet())}
				>+ Subnet</button
			>{:else}<span class={badge}>Hanya baca</span>{/if}
	</header>
	{#if !online || error || notice}<p class={error || !online ? warning : badge} role="status">
			{!online ? offlineMessage : error || notice}
		</p>{/if}
	{#if write && edit}
		<form
			class={card + ' grid gap-3 md:grid-cols-3'}
			onsubmit={(e) => {
				e.preventDefault();
				run(saveNetwork);
			}}
		>
			<label>Nama subnet<input class={field} required bind:value={edit.name} /></label>
			<label
				>CIDR<input
					class={field}
					placeholder="10.1.0.0/24"
					disabled={!!edit.id}
					required
					bind:value={edit.cidr}
				/></label
			>
			<label>Gateway<input class={field} bind:value={edit.gateway} /></label>
			<label
				>VLAN<input
					type="number"
					min="1"
					max="4094"
					class={field}
					bind:value={edit.vlanId}
				/></label
			>
			<label
				><input type="checkbox" class="accent-blue-700" bind:checked={edit.isActive} /> Aktif</label
			>
			<div class="flex gap-2">
				<button class={button} type="button" onclick={() => (edit = undefined)}>Batal</button
				><button type="submit" class={primary} disabled={busy}>Simpan subnet</button>
			</div>
		</form>{/if}
	<section class={card}>
		<form
			class="flex gap-2"
			onsubmit={(e) => {
				e.preventDefault();
				run(() => loadNetworks());
			}}
		>
			<input
				class={field}
				placeholder="Nama subnet atau CIDR"
				aria-label="Cari subnet"
				bind:value={networkSearch}
			/><button class={button + ' shrink-0'} type="submit">Cari subnet</button>
		</form>
		<div class="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
			{#each networks as s (s.id)}
				<button
					class={'rounded-xl border p-3 text-left ' +
						(selected?.id === s.id
							? 'border-blue-600 bg-blue-50'
							: 'border-slate-200 bg-white hover:bg-slate-50')}
					type="button"
					disabled={busy}
					onclick={() => run(() => select(s))}
				>
					<strong class="block break-words">{s.name}</strong><span
						class="block font-mono text-blue-800">{s.cidr}</span
					><span class="text-xs text-slate-500"
						>VLAN {s.vlanId ?? '—'} · {s.isActive
							? (s.gateway ?? 'Tanpa gateway')
							: 'Nonaktif'}</span
					>
				</button>{:else}<p class="text-slate-500">Subnet tidak ditemukan.</p>{/each}
		</div>
		<InventoryPager current={subPage} total={subTotal} go={(n) => run(() => loadNetworks(n))} />
		{#if selected}
			<div class="flex flex-wrap items-center gap-2">
				<span class={badge}>{selected.cidr}</span><button
					class={button}
					type="button"
					onclick={() => run(() => select())}>Semua subnet</button
				>
				{#if write}<button
						class={button}
						type="button"
						onclick={() => {
							if (selected) edit = { ...selected };
						}}>Edit subnet</button
					>
					{#if selected.isActive}<button class={primary} type="button" onclick={() => begin()}
							>+ Alokasi</button
						>{/if}{/if}
			</div>
			{#if selected.isActive}<p class="text-xs text-slate-600">
					Saran IP kosong · Alamat belum dipesan
				</p>
				<div class="flex flex-wrap gap-2">
					{#each free as addr (addr)}
						{#if write}<button
								class={button + ' font-mono'}
								type="button"
								onclick={() => begin(undefined, addr)}>{addr}</button
							>{:else}<span class={badge + ' font-mono'}>{addr}</span>{/if}
					{:else}<span>Subnet penuh.</span>{/each}<button
						class={button}
						type="button"
						onclick={() => run(suggestions)}>Perbarui</button
					>
				</div>{/if}
		{/if}
	</section>
	{#if write && entry}
		<form
			id="ip-form"
			class={card}
			onsubmit={(e) => {
				e.preventDefault();
				run(saveEntry);
			}}
		>
			<h2 class="font-bold">
				{entry.id ? 'Edit alokasi · Perubahan IP melepas alamat lama' : 'Alokasi baru'}
			</h2>
			<div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
				<label
					>Subnet<select class={field} required bind:value={entry.subnetId}>
						{#if !networks.some((s) => s.id === entry?.subnetId)}<option value={entry.subnetId}
								>Subnet saat ini</option
							>{/if}
						{#each networks.filter((s) => s.isActive) as s (s.id)}<option value={s.id}
								>{s.name} · {s.cidr}</option
							>{/each}</select
					></label
				>
				<label>IPv4<input class={field} required bind:value={entry.ipAddress} /></label>
				<label>Label perangkat<input class={field} required bind:value={entry.label} /></label>
				<label
					>Jenis perangkat<select class={field} bind:value={entry.deviceType}
						>{#each types as t (t)}<option>{t}</option>{/each}</select
					></label
				>
				<label
					>Lokasi<select class={field} bind:value={entry.locationId}
						><option value={null}>Tanpa lokasi</option>{#each locations as l (l.id)}<option
								value={l.id}>{l.name}</option
							>{/each}</select
					></label
				>
				{#if ['AP', 'ROUTER', 'SWITCH'].includes(entry.deviceType)}<label
						>Catatan port<input class={field} bind:value={entry.portNote} /></label
					>{/if}
				{#if entry.deviceType === 'AP'}<label
						>SSID<input class={field} maxlength="32" bind:value={entry.ssid} /></label
					>{/if}
				{#if entry.deviceType === 'CCTV'}<label
						>Referensi NVR<input class={field} bind:value={entry.nvrRef} /></label
					><label
						>Channel<input class={field} type="number" min="1" bind:value={entry.channel} /></label
					>{/if}
			</div>
			<StockTargets {read} onlyAsset bind:value={assets} />
			<p class="text-xs text-slate-500">Jangan masukkan kata sandi atau kredensial perangkat.</p>
			<button type="button" class={button} onclick={() => (entry = undefined)}>Batal</button>
			<button class={primary} type="submit" disabled={busy}>Simpan alokasi</button>
		</form>{/if}
	<section class={card}>
		<h2 class="font-bold">Daftar perangkat</h2>
		<form
			class="grid gap-2 sm:grid-cols-3 lg:grid-cols-6"
			onsubmit={(e) => {
				e.preventDefault();
				run(() => load());
			}}
		>
			<input class={field} placeholder="IP atau label" aria-label="Cari IP" bind:value={search} />
			<input
				class={field}
				placeholder="VLAN"
				aria-label="VLAN"
				type="number"
				min="1"
				max="4094"
				bind:value={vlanId}
			/>
			<select class={field} aria-label="Jenis perangkat" bind:value={deviceType}
				><option value="">Semua jenis</option>{#each types as t (t)}<option>{t}</option
					>{/each}</select
			>
			<select class={field} aria-label="Lokasi" bind:value={locationId}
				><option value="">Semua lokasi</option>{#each locations as l (l.id)}<option value={l.id}
						>{l.name}</option
					>{/each}</select
			>
			<select class={field} aria-label="Status" bind:value={released}
				><option value={false}>Aktif</option><option value={true}>Riwayat lepas</option></select
			>
			<button type="submit" class={primary} disabled={busy || !online}>Cari IP</button>
		</form>
		{#if assetId}<button
				class={button}
				type="button"
				onclick={() => {
					assetId = '';
					run(() => load());
				}}>Hapus filter aset ×</button
			>{/if}
		{#each rows as row (row.id)}
			<article
				class="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 py-3"
			>
				<div class="space-y-1 break-all">
					<strong class="font-mono text-base text-blue-800">{row.ipAddress}</strong>
					<span class={badge}>{row.deviceType}</span>
					<p class="font-semibold">{row.label} · {row.subnet.name}</p>
					<p class="text-xs text-slate-600">
						{[
							row.assetCode,
							row.locationName,
							row.portNote,
							row.ssid,
							row.nvrRef,
							row.channel ? 'CH ' + row.channel : ''
						]
							.filter(Boolean)
							.join(' · ')}
					</p>
					{#if row.releasedAt}<p class="text-xs text-slate-500">
							Dilepas {new Date(row.releasedAt).toLocaleString('id-ID')}
						</p>{/if}
				</div>
				{#if write && !row.releasedAt}<div class="flex gap-2">
						<button class={button} type="button" onclick={() => begin(row)}>Edit</button><button
							class={button + ' text-red-700'}
							type="button"
							onclick={() => run(() => release(row))}>Lepas</button
						>
					</div>{/if}
			</article>
		{:else}<p class="py-3 text-center text-slate-500">
				{busy ? 'Memuat…' : 'Tidak ada alokasi yang cocok.'}
			</p>{/each}
		<InventoryPager {current} {total} go={(n) => run(() => load(n))} />
	</section>
</div>
