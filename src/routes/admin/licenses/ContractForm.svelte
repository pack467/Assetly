<script lang="ts">
	import { kinds } from '$lib/shared/schemas/license';
	import { adminRequest, type Option } from '$lib/client/cmdb';
	type Contract = {
		id: string;
		version: number;
		code: string;
		name: string;
		kind: string;
		vendorId: string | null;
		referenceNo: string | null;
		seatLimit: number | null;
		startsOn: string | null;
		expiresOn: string | null;
		isActive: boolean;
	};
	let {
		contract,
		vendors,
		saved
	}: { contract?: Contract; vendors: Option[]; saved: (id: string) => Promise<void> } = $props();
	let kind = $state('SOFTWARE'),
		busy = $state(false),
		error = $state('');
	let software = $derived((contract?.kind ?? kind) === 'SOFTWARE');
	let op = crypto.randomUUID();
	async function submit(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
		event.preventDefault();
		if (busy) return;
		const data = Object.fromEntries(new FormData(event.currentTarget));
		const fields = {
			name: data.name,
			referenceNo: data.referenceNo || null,
			startsOn: data.startsOn || null,
			vendorId: data.vendorId || null,
			seatLimit: software ? Number(data.seatLimit) : null
		};
		busy = true;
		error = '';
		try {
			const res = contract
				? await adminRequest('license-contracts/' + contract.id, 'PATCH', {
						...fields,
						version: contract.version,
						isActive: data.isActive === 'true'
					})
				: await adminRequest('license-contracts', 'POST', {
						...fields,
						code: data.code,
						kind,
						expiresOn: data.expiresOn || null,
						clientOpId: op
					});
			op = crypto.randomUUID();
			await saved(contract?.id ?? res.id);
		} catch (e) {
			error = String(e);
		} finally {
			busy = false;
		}
	}
</script>

<section>
	<h2>{contract ? 'Edit kontrak' : 'Kontrak baru'}</h2>
	<p>
		Gunakan nomor invoice, PO atau kontrak saja. Dilarang memasukkan kunci, kode aktivasi, sandi
		atau token.
	</p>
	<form onsubmit={submit} autocomplete="off">
		{#if !contract}
			<label>Kode<input name="code" required maxlength="48" placeholder="LIC-001" /></label>
			<label
				>Jenis<select bind:value={kind}
					>{#each kinds as k (k)}<option>{k}</option>{/each}</select
				></label
			>
		{:else}
			<label
				>Status<select name="isActive"
					><option value="true" selected={contract.isActive}>Aktif</option><option
						value="false"
						selected={!contract.isActive}>Nonaktif</option
					></select
				></label
			>
		{/if}
		<label>Nama<input name="name" value={contract?.name ?? ''} required maxlength="120" /></label>
		<label
			>Vendor<select name="vendorId"
				><option value="">Tanpa vendor</option>
				{#each vendors.filter((v) => v.isActive || v.id === contract?.vendorId) as v (v.id)}<option
						value={v.id}
						selected={contract?.vendorId === v.id}>{v.name}{v.isActive ? '' : ' (nonaktif)'}</option
					>{/each}</select
			></label
		>
		<label
			>No. referensi<input
				name="referenceNo"
				value={contract?.referenceNo ?? ''}
				maxlength="80"
			/></label
		>
		<label>Mulai<input type="date" name="startsOn" value={contract?.startsOn ?? ''} /></label>
		{#if !contract}<label
				>Berakhir {software ? '(opsional)' : ''}<input
					type="date"
					name="expiresOn"
					required={!software}
				/></label
			>{/if}
		{#if software}<label
				>Kuota seat<input
					type="number"
					name="seatLimit"
					required
					min="1"
					value={contract?.seatLimit ?? 1}
				/></label
			>{/if}
		<button class="primary" disabled={busy}>Simpan kontrak</button>
	</form>
	{#if error}<div role="alert">{error}</div>{/if}
</section>
