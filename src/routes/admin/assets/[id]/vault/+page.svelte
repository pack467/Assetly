<script lang="ts">
	import { onMount } from 'svelte';
	import { beforeNavigate } from '$app/navigation';
	import { page } from '$app/state';
	import { kinds, reasons, type VaultKind, type VaultValue } from '$lib/shared/vault';
	import { vaultVisibility } from '$lib/client/vaultVisibility';
	const titles = {
		BITLOCKER_RECOVERY_KEY: 'Kunci pemulihan BitLocker',
		BIOS_UEFI_PASSWORD: 'Password BIOS / UEFI',
		LOCAL_ADMIN: 'Administrator lokal'
	};
	const labels = {
		DEVICE_SETUP: 'Penyiapan perangkat',
		ACCOUNT_RECOVERY: 'Pemulihan akses',
		MAINTENANCE: 'Pemeliharaan',
		SECURITY_INCIDENT: 'Insiden keamanan',
		CREDENTIAL_CHANGE: 'Penggantian kredensial'
	};
	type Meta = { kind: VaultKind; updatedAt: string; revision: number };
	let items = $state<Meta[]>([]),
		kind = $state<VaultKind>('BITLOCKER_RECOVERY_KEY'),
		reason = $state(''),
		write = $state(false),
		busy = $state(false),
		ready = $state(false),
		message = $state(''),
		error = $state(''),
		assetName = $state('');
	let dialog: HTMLDialogElement,
		form = $state<HTMLFormElement>();
	let shown = $state.raw<VaultValue | null>(null);
	const visibility = vaultVisibility(() => {
		shown = null;
		dialog?.close();
		form?.reset();
	});
	const base = $derived('/api/v1/assets/' + encodeURIComponent(page.params.id ?? ''));
	const revision = $derived(items.find((row) => row.kind === kind)?.revision ?? 0);
	const inputClass = 'mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2';
	onMount(() => visibility.listen(window, document));
	beforeNavigate(() => visibility.hide());
	$effect(() => {
		const controller = new AbortController();
		ready = false;
		items = [];
		assetName = '';
		message = '';
		void load(base, controller.signal);
		return () => controller.abort();
	});
	async function load(path: string, signal: AbortSignal) {
		try {
			const [data, meta] = await Promise.all(
				[path, path + '/secrets'].map(async (url) => {
					const res = await fetch(url, { cache: 'no-store', signal });
					if (!res.ok) throw new Error();
					return res.json();
				})
			);
			if (!signal.aborted) {
				items = meta.items;
				assetName = data.asset.code + ' · ' + data.asset.name;
				ready = true;
			}
		} catch {
			if (!signal.aborted)
				message = 'Brankas tidak tersedia. Periksa sesi, aset dan konfigurasi server.';
		}
	}
	let ticket = 0;
	function open(selected: VaultKind, isWrite: boolean) {
		ticket = visibility.begin();
		kind = selected;
		write = isWrite;
		reason = '';
		error = '';
		message = '';
		dialog.showModal();
	}
	async function submit(event: SubmitEvent) {
		event.preventDefault();
		if (busy || !ready || !form) return;
		const current = ticket;
		const selected = kind;
		const changing = write;
		const data = new FormData(form);
		const value = data.get('credential');
		const body = JSON.stringify({
			reasonCode: reason,
			totpCode: data.get('otp'),
			...(changing
				? {
						expectedRevision: revision,
						secretValue:
							selected === 'LOCAL_ADMIN'
								? { username: data.get('username'), password: value }
								: value
					}
				: {})
		});
		form.reset();
		reason = '';
		busy = true;
		error = '';
		try {
			const res = await fetch(base + '/secrets/' + selected + (changing ? '' : '/reveal'), {
				method: changing ? 'PUT' : 'POST',
				headers: { 'content-type': 'application/json' },
				body,
				cache: 'no-store',
				redirect: 'error'
			});
			const result = await res.json();
			if (current !== ticket || !dialog.open || document.hidden || !document.hasFocus()) return;
			if (!res.ok) {
				error = result.error?.message ?? 'Akses ditolak.';
				return;
			}
			if (changing) {
				items = [...items.filter((row) => row.kind !== selected), result];
				visibility.hide();
				message = 'Kredensial tersimpan.';
			} else
				visibility.show(current, () => {
					shown = result.secretValue;
				});
		} catch {
			error = 'Permintaan gagal. Periksa revisi sebelum mencoba lagi.';
		} finally {
			busy = false;
		}
	}
</script>

<a href="/admin/assets" class="text-sm font-medium text-blue-800">← Kembali ke barang</a>
<h1 class="mt-4 text-2xl font-bold">Brankas kredensial</h1>
<p class="mt-1 font-medium">{assetName}</p>
<p class="my-4 text-sm text-slate-600">
	Setiap penyimpanan dan pembukaan dicatat. Gunakan kode autentikator baru untuk setiap tindakan.
</p>
<p role="status">{message}</p>
{#if ready}
	<section class="divide-y divide-slate-200 rounded-xl border border-slate-200 bg-white px-5">
		{#each kinds as k (k)}
			{@const row = items.find((i) => i.kind === k)}
			<div class="flex flex-wrap items-center justify-between gap-3 py-5">
				<div>
					<h2 class="font-semibold">{titles[k]}</h2>
					<p class="mt-1 text-sm text-slate-500">
						{row
							? 'Revisi ' + row.revision + ' · ' + new Date(row.updatedAt).toLocaleString('id-ID')
							: 'Belum tersimpan'}
					</p>
				</div>
				<div class="flex gap-2 text-sm">
					{#if row}<button
							disabled={busy}
							class="rounded-lg border border-slate-300 px-4 py-2"
							onclick={() => open(k, false)}>Buka</button
						>{/if}
					<button
						disabled={busy}
						class="rounded-lg bg-slate-900 px-4 py-2 text-white"
						onclick={() => open(k, true)}>{row ? 'Ganti' : 'Simpan'}</button
					>
				</div>
			</div>
		{/each}
	</section>
{/if}
<dialog
	bind:this={dialog}
	aria-labelledby="vault-title"
	oncancel={() => visibility.hide()}
	class="m-auto w-full max-w-md rounded-xl p-6 shadow-lg backdrop:bg-slate-900/50"
>
	<h2 id="vault-title" class="text-lg font-bold">{titles[kind]}</h2>
	{#if shown !== null}
		<p class="my-3 text-sm">
			Nilai disembunyikan dalam 30 detik atau saat jendela kehilangan fokus.
		</p>
		<div class="rounded-lg bg-slate-100 p-4 font-mono whitespace-pre-wrap break-all">
			{typeof shown === 'string'
				? shown
				: 'Pengguna: ' + shown.username + '\nPassword: ' + shown.password}
		</div>
		<button
			class="mt-4 w-full rounded-lg bg-slate-900 p-3 text-white"
			onclick={() => visibility.hide()}>Sembunyikan</button
		>
	{:else}
		<form
			bind:this={form}
			method="post"
			autocomplete="off"
			class="mt-4 grid gap-4 text-sm"
			onsubmit={submit}
		>
			{#if write}
				{#if kind === 'LOCAL_ADMIN'}<label
						>Nama pengguna<input
							class={inputClass}
							required
							name="username"
							maxlength="128"
							autocomplete="off"
						/></label
					>{/if}
				<label
					>{kind === 'BITLOCKER_RECOVERY_KEY' ? 'Kunci 48 digit' : 'Password baru'}<input
						class={inputClass}
						type="password"
						name="credential"
						maxlength="1024"
						autocomplete="new-password"
						required
					/></label
				>
			{/if}
			<label
				>Alasan<select class={inputClass} required bind:value={reason}
					><option value="">Pilih alasan</option>{#each reasons as r (r)}<option value={r}
							>{labels[r]}</option
						>{/each}</select
				></label
			>
			<label
				>Kode autentikator<input
					class={inputClass}
					name="otp"
					inputmode="numeric"
					pattern="[0-9]{6}"
					maxlength="6"
					required
					autocomplete="off"
				/></label
			>
			{#if error}<p class="text-red-700" role="alert">{error}</p>{/if}
			<div class="flex justify-end gap-4">
				<button type="button" onclick={() => visibility.hide()}>Batal</button>
				<button disabled={busy} class="rounded-lg bg-slate-900 px-4 py-2 text-white"
					>{busy ? 'Memproses…' : write ? 'Simpan' : 'Buka selama 30 detik'}</button
				>
			</div>
		</form>
	{/if}
</dialog>
