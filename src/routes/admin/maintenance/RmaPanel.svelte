<script lang="ts">
	import { adminRequest } from '$lib/client/cmdb';
	import ReceiptCamera from './ReceiptCamera.svelte';
	let {
		id,
		asset,
		onchange
	}: {
		id: string;
		asset: { name: string; code: string };
		onchange: (cost: number | null) => void;
	} = $props();
	type Rma = {
		status: string;
		rmaNumber: string | null;
		claimType: string;
		carrierName: string | null;
		carrierCompany: string | null;
		trackingNumber: string | null;
		cost: number | null;
		costDetails: string | null;
		serviceWarrantyExpiresAt: string | null;
		receiptEvidenceId: string | null;
		returnedFromVendorAt: string | null;
		gatePasses: { id: string; direction: string; documentNo: string }[];
	};
	let dirty = $state(false);
	let ticket = $state<Rma>(),
		open = $state(false),
		busy = $state(false),
		error = $state(''),
		notice = $state(''),
		receipt = $state(''),
		warranty = $state('');
	let origin = $state(''),
		destination = $state(''),
		arrival = $state(''),
		carrier = $state(''),
		company = $state('');
	const path = $derived('maintenance-tickets/' + id);
	const direction = $derived(ticket?.gatePasses.length ? 'IN' : 'OUT');
	const field =
		'mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-normal text-slate-900 disabled:bg-slate-100';
	const button =
		'rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-blue-800 hover:bg-blue-50 disabled:opacity-50';
	const primary =
		'rounded-lg border border-blue-800 bg-blue-700 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-50';
	const local = (iso: string) => {
		const d = new Date(iso);
		return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
	};
	function display(row: Rma) {
		ticket = row;
		dirty = false;
		warranty = row.serviceWarrantyExpiresAt ? local(row.serviceWarrantyExpiresAt) : '';
		carrier = row.returnedFromVendorAt || !row.gatePasses.length ? (row.carrierName ?? '') : '';
		company = carrier ? (row.carrierCompany ?? '') : '';
		onchange(row.cost);
	}
	async function run(action: () => Promise<void>) {
		if (busy) return;
		error = '';
		notice = '';
		busy = true;
		try {
			await action();
		} catch (e) {
			error = e instanceof Error ? e.message : 'Permintaan gagal. Coba kembali.';
		} finally {
			busy = false;
		}
	}
	function toggle() {
		open = !open;
		receipt = '';
		if (open)
			run(async () => {
				ticket = undefined;
				display((await adminRequest(path + '/rma')).ticket);
			});
	}
	async function save() {
		if (!ticket) return;
		const { rmaNumber, claimType, carrierName, carrierCompany, trackingNumber, cost, costDetails } =
			ticket;
		const data = {
			rmaNumber: rmaNumber?.trim() || null,
			claimType,
			carrierName: carrierName?.trim() || null,
			carrierCompany: carrierCompany?.trim() || null,
			trackingNumber: trackingNumber?.trim() || null,
			cost: cost ?? null,
			costDetails: costDetails || null,
			serviceWarrantyExpiresAt: warranty ? new Date(warranty).toISOString() : null
		};
		display((await adminRequest(path + '/rma', 'PATCH', data)).ticket);
		notice = 'Data servis tersimpan.';
	}
	async function issue() {
		if (dirty) throw new Error('Simpan perubahan RMA terlebih dahulu.');
		const body = {
			direction,
			origin,
			destination,
			carrierName: carrier,
			carrierCompany: company.trim() || null,
			...(direction === 'IN' ? { returnedFromVendorAt: new Date(arrival).toISOString() } : {})
		};
		if (
			!window.confirm('Terbitkan surat ' + direction + '? Nomor dan isi surat tidak dapat diubah.')
		)
			return;
		await adminRequest(path + '/gate-passes', 'POST', body);
		display((await adminRequest(path + '/rma')).ticket);
		[origin, destination] = [destination, origin];
		notice = 'Surat jalan terbit dan siap dicetak.';
	}
</script>

<section class="space-y-3 rounded-xl border border-sky-200 bg-sky-50/60 p-4 text-sm text-slate-800">
	<div class="flex flex-wrap items-center justify-between gap-2">
		<h3 class="font-bold">Servis vendor · RMA</h3>
		<button type="button" class={button} disabled={busy} aria-expanded={open} onclick={toggle}
			>{open ? 'Tutup panel' : 'Detail dan surat jalan'}</button
		>
	</div>
	{#if open && ticket}
		{@const done = ticket.status === 'DONE'}
		<fieldset
			oninput={() => (dirty = true)}
			onchange={() => (dirty = true)}
			disabled={done || busy}
			class="grid gap-3 text-xs font-semibold sm:grid-cols-2 lg:grid-cols-3"
		>
			<label>Nomor RMA<input class={field} maxlength="160" bind:value={ticket.rmaNumber} /></label>
			<label
				>Jenis klaim<select class={field} bind:value={ticket.claimType}
					><option value="WARRANTY">Garansi</option><option value="PAID">Berbayar</option></select
				></label
			>
			<label>Resi<input class={field} bind:value={ticket.trackingNumber} /></label>
			<label>Pembawa<input class={field} bind:value={ticket.carrierName} /></label>
			<label>Perusahaan kurir<input class={field} bind:value={ticket.carrierCompany} /></label>
			<label
				>Akhir garansi servis<input
					class={field}
					type="datetime-local"
					step="1"
					disabled={!ticket.returnedFromVendorAt}
					bind:value={warranty}
				/></label
			>
			<label
				>Biaya aktual (Rp)<input
					class={field}
					type="number"
					min="0"
					step="0.01"
					bind:value={ticket.cost}
				/></label
			>
			<label class="sm:col-span-2"
				>Rincian biaya<textarea
					rows="2"
					class={field}
					maxlength="2000"
					bind:value={ticket.costDetails}
				></textarea></label
			>
		</fieldset>
		{#if !done}<button type="button" class={primary} disabled={busy} onclick={() => run(save)}
				>Simpan data RMA</button
			>{/if}
		{#if ticket.receiptEvidenceId}
			<button
				type="button"
				class={button}
				disabled={busy}
				onclick={() =>
					run(async () => {
						receipt = (await adminRequest('evidence/' + ticket?.receiptEvidenceId)).signedUrl;
					})}>Lihat nota privat</button
			>
			{#if receipt}<img
					class="max-h-96 rounded-lg border border-slate-300"
					src={receipt}
					alt="Nota servis vendor"
				/>{/if}
		{:else if !done}
			<ReceiptCamera
				{asset}
				attach={async (receiptEvidenceId) => {
					const result = await adminRequest(path + '/rma', 'PATCH', { receiptEvidenceId });
					if (ticket) ticket.receiptEvidenceId = result.ticket.receiptEvidenceId;
				}}
			/>
		{/if}
		<div class="space-y-3 rounded-lg border border-slate-200 bg-white p-3">
			<div class="flex flex-wrap items-center gap-2">
				<h4 class="font-bold">Surat jalan satpam</h4>
				<span class="rounded-full bg-teal-100 px-2.5 py-1 text-xs font-semibold text-teal-900"
					>{ticket.returnedFromVendorAt
						? 'Diterima ' + new Date(ticket.returnedFromVendorAt).toLocaleString('id-ID')
						: done
							? 'Selesai tanpa surat masuk'
							: direction === 'OUT'
								? 'Belum keluar'
								: 'Menunggu kembali'}</span
				>
			</div>
			{#each ticket.gatePasses as pass (pass.id)}
				<a
					class={button + ' inline-block'}
					target="_blank"
					rel="noreferrer"
					href={'/api/v1/gate-passes/' + pass.id + '/pdf'}
					>Cetak PDF {pass.direction === 'OUT' ? 'keluar' : 'masuk'} · {pass.documentNo}</a
				>
			{/each}
			{#if !done && !ticket.returnedFromVendorAt}
				<p class="text-xs text-slate-600">
					Simpan perubahan RMA sebelum menerbitkan surat. Data pembawa aktual di bawah ini akan
					tercetak permanen.
				</p>
				<form
					class="grid gap-3 text-xs font-semibold sm:grid-cols-2"
					onsubmit={(event) => {
						event.preventDefault();
						run(issue);
					}}
				>
					<label>Asal<input class={field} required maxlength="160" bind:value={origin} /></label>
					<label
						>Tujuan<input class={field} required maxlength="160" bind:value={destination} /></label
					>
					<label
						>Pembawa aktual<input
							class={field}
							required
							maxlength="160"
							bind:value={carrier}
						/></label
					>
					<label
						>Perusahaan / kurir<input class={field} maxlength="160" bind:value={company} /></label
					>
					{#if direction === 'IN'}<label
							>Waktu diterima<input
								class={field}
								type="datetime-local"
								step="1"
								required
								bind:value={arrival}
							/></label
						>{/if}
					<button type="submit" disabled={busy || dirty} class={primary + ' self-end'}
						>Terbitkan surat {direction === 'OUT' ? 'keluar' : 'masuk'} ({direction})</button
					>
				</form>
			{/if}
		</div>
	{/if}
	{#if error}<p role="alert" class="rounded-lg border border-red-200 bg-red-50 p-3 text-red-800">
			{error}
		</p>{:else if busy || notice}<p role="status" class="text-xs text-teal-800">
			{busy ? 'Memproses…' : notice}
		</p>{/if}
</section>
