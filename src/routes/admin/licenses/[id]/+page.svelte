<script lang="ts">
	import '../licenses.css';
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import { adminRequest, masterOptions, type Option } from '$lib/client/cmdb';
	import ContractForm from '../ContractForm.svelte';
	type Contract = {
		id: string;
		version: number;
		code: string;
		name: string;
		kind: string;
		vendorId: string | null;
		vendor: Option | null;
		referenceNo: string | null;
		seatLimit: number | null;
		startsOn: string | null;
		expiresOn: string | null;
		isActive: boolean;
		used: number;
		remaining: number;
	};
	type Seat = {
		id: string;
		user: Option | null;
		asset: Option | null;
		assignedBy: Option;
		assignedAt: string;
		releasedAt: string | null;
		releasedBy: Option | null;
		releaseReason: string | null;
	};
	let c = $state<Contract | null>(null),
		vendors = $state<Option[]>([]),
		seats = $state<Seat[]>([]),
		n = $state(1),
		pages = $state(1);
	let busy = $state(false),
		error = $state(''),
		notice = $state(''),
		end = $state(''),
		search = $state(''),
		target = $state('users'),
		options = $state<Option[]>([]),
		selected = $state(''),
		reason = $state(''),
		releasing = $state('');
	const path = () => 'license-contracts/' + page.params.id;
	let attempt: { key: string; id: string } | undefined;
	async function load(index = 1) {
		error = '';
		try {
			const res = await adminRequest(path());
			const row: Contract = res.contract;
			const choices = await masterOptions('vendors');
			if (row.vendor && !row.vendor.isActive) choices.push(row.vendor);
			vendors = choices;
			if (row.seatLimit) {
				const history = await adminRequest(path() + '/seats?page=' + index);
				seats = history.items;
				n = index;
				pages = history.pagination.totalPages;
			}
			c = row;
		} catch (e) {
			error = String(e);
		}
	}
	async function post(url: string, body: object) {
		if (busy) return;
		busy = true;
		error = '';
		notice = '';
		const key = JSON.stringify({ url, body });
		if (attempt?.key !== key) attempt = { key, id: crypto.randomUUID() };
		try {
			await adminRequest(url, 'POST', { ...body, clientOpId: attempt.id });
			attempt = undefined;
			notice = 'Perubahan tersimpan.';
			selected = '';
			end = '';
			releasing = '';
			reason = '';
			await load();
		} catch (e) {
			error = String(e);
		} finally {
			busy = false;
		}
	}
	async function lookup() {
		busy = true;
		error = '';
		options = [];
		selected = '';
		try {
			const res = await adminRequest(
				target +
					'?pageSize=100&search=' +
					encodeURIComponent(search) +
					(target === 'users' ? '&isActive=true' : '')
			);
			options = res.items.filter(
				(v: { status?: string }) => v.status !== 'LOST' && v.status !== 'RETIRED'
			);
			if (!options.length) error = 'Target aktif tidak ditemukan.';
		} catch (e) {
			error = String(e);
		} finally {
			busy = false;
		}
	}
	onMount(() => {
		void load();
	});
</script>

<div class="licenses">
	<div class="bar justify-between">
		<a href="/admin/licenses">← Semua kontrak</a><button onclick={() => load(n)} disabled={busy}
			>Muat ulang</button
		>
	</div>
	{#if error}<div role="alert">{error}</div>{/if}
	{#if notice}<div role="status">{notice}</div>{/if}
	{#if c}
		<div>
			<h1>{c.code} · {c.name}</h1>
			<p>
				{c.kind} · {c.isActive ? 'Aktif' : 'Nonaktif'} · {c.vendor?.name ?? 'Tanpa vendor'} · Berakhir
				{c.expiresOn ?? 'tanpa batas'}
			</p>
		</div>
		{#key c}<ContractForm contract={c} {vendors} saved={() => load()} />{/key}
		<section>
			<h2>Perpanjangan</h2>
			<form
				onsubmit={(event) => {
					event.preventDefault();
					void post(path() + '/renew', { expiresOn: end, version: c?.version });
				}}
			>
				<label>Tanggal akhir baru (WIB)<input type="date" required bind:value={end} /></label
				><button disabled={busy}>Perpanjang</button>
			</form>
		</section>
		{#if c.seatLimit}
			<section>
				<h2>Alokasi seat · {c.used} / {c.seatLimit} terpakai · {c.remaining} tersisa</h2>
				<form
					onsubmit={(event) => {
						event.preventDefault();
						void lookup();
					}}
				>
					<label
						>Target<select
							disabled={busy}
							bind:value={target}
							onchange={() => {
								options = [];
								selected = '';
							}}><option value="users">Karyawan</option><option value="assets">Aset</option></select
						></label
					>
					<label>Nama, email atau kode<input bind:value={search} /></label><button disabled={busy}
						>Cari</button
					>
				</form>
				{#if options.length}
					<form
						class="mt-3"
						onsubmit={(event) => {
							event.preventDefault();
							void post(path() + '/seats', {
								[target === 'users' ? 'userId' : 'assetId']: selected
							});
						}}
					>
						<label
							>Pilih target<select required bind:value={selected}
								><option value="">Pilih…</option>{#each options as o (o.id)}<option value={o.id}
										>{o.name} · {o.code ?? ('email' in o ? o.email : o.id)}</option
									>{/each}</select
							></label
						>
						<button class="primary" disabled={busy || !c.isActive || !c.remaining}
							>Alokasikan</button
						>
					</form>
				{/if}
				<table>
					<thead
						><tr
							><th>Riwayat seat</th><th>Diberikan</th><th>Dilepas</th><th>Alasan / tindakan</th></tr
						></thead
					>
					<tbody
						>{#each seats as seat (seat.id)}<tr>
								<td>{seat.asset ? seat.asset.code + ' · ' + seat.asset.name : seat.user?.name}</td>
								<td>{new Date(seat.assignedAt).toLocaleString('id-ID')} · {seat.assignedBy.name}</td
								>
								<td
									>{seat.releasedAt
										? new Date(seat.releasedAt).toLocaleString('id-ID') +
											' · ' +
											seat.releasedBy?.name
										: 'Aktif'}</td
								>
								<td
									>{#if seat.releasedAt}{seat.releaseReason}
									{:else if releasing === seat.id}
										<form
											onsubmit={(event) => {
												event.preventDefault();
												void post('license-seats/' + seat.id + '/release', {
													releaseReason: reason
												});
											}}
										>
											<label
												>Alasan pelepasan<input
													required
													maxlength="240"
													bind:value={reason}
												/></label
											><button disabled={busy}>Konfirmasi</button><button
												type="button"
												onclick={() => (releasing = '')}>Batal</button
											>
										</form>
									{:else}<button
											disabled={busy}
											onclick={() => {
												releasing = seat.id;
												reason = '';
											}}>Lepas seat</button
										>{/if}</td
								></tr
							>
						{:else}<tr><td colspan="4">Belum ada alokasi.</td></tr>{/each}</tbody
					>
				</table>
				<button disabled={busy || n === 1} onclick={() => load(n - 1)}>Sebelumnya</button>
				{n} <button disabled={busy || n >= pages} onclick={() => load(n + 1)}>Berikutnya</button>
			</section>
		{/if}
	{/if}
</div>
