<script lang="ts">
	import '../../clearances/clearance.css';
	import { onMount } from 'svelte';
	import { adminRequest } from '$lib/client/cmdb';
	import { accessKinds } from '$lib/shared/schemas/clearance';
	let { employeeId, active }: { employeeId: string; active: boolean } = $props();
	type Entry = {
		id: string;
		kind: string;
		systemName: string;
		accountIdentifier: string;
		accessScope: string;
		grantedAt: string;
		grantedBy: { name: string };
		revokedAt: string | null;
		revokedBy: { name: string } | null;
		revocationRef: string | null;
	};
	let items = $state<Entry[]>([]),
		openId = $state(''),
		busy = $state(false),
		error = $state(''),
		ready = $state(false);
	const path = () => 'employees/' + employeeId + '/account-accesses';
	async function load() {
		try {
			const [access, cases] = await Promise.all([
				adminRequest(path()),
				adminRequest('clearances?state=OPEN&employeeId=' + employeeId)
			]);
			items = access.items;
			openId = cases.items[0]?.id ?? '';
			ready = true;
		} catch (e) {
			ready = false;
			error = String(e);
		}
	}
	async function submit(event: SubmitEvent & { currentTarget: HTMLFormElement }, id?: string) {
		event.preventDefault();
		if (busy) return;
		const form = event.currentTarget;
		busy = true;
		error = '';
		try {
			await adminRequest(id ? 'account-accesses/' + id + '/revoke' : path(), 'POST', {
				...Object.fromEntries(new FormData(form)),
				clientOpId: crypto.randomUUID()
			});
			form.reset();
			await load();
		} catch (e) {
			error = String(e);
			await load();
		} finally {
			busy = false;
		}
	}
	onMount(() => {
		void load();
	});
</script>

<div class="clr" id="account-accesses">
	<section>
		<div class="bar justify-between">
			<h2>Matriks akses akun</h2>
			{#if openId}<a href={'/admin/clearances/' + openId}>IT Clearance · OPEN</a>
			{:else if active && ready}<a href={'/admin/clearances?employeeId=' + employeeId}
					>Buka IT Clearance</a
				>{/if}
		</div>
		<p>
			Catat hak yang sudah diberikan atau dicabut di sistem sumber. Jangan masukkan kata sandi, PIN,
			token atau data biometrik.
		</p>
		{#if error}<div role="alert">{error}</div>{/if}
		{#if openId}<p>Selama clearance terbuka, hanya pencabutan hak yang diizinkan.</p>
		{:else if active && ready}
			<form autocomplete="off" onsubmit={(e) => submit(e)}>
				<label
					>Jenis<select name="kind"
						>{#each accessKinds as k (k)}<option>{k}</option>{/each}</select
					></label
				>
				<label>Sistem<input name="systemName" required maxlength="150" /></label>
				<label>ID akun / MAC<input name="accountIdentifier" required maxlength="150" /></label>
				<label>Cakupan hak<input name="accessScope" required maxlength="150" /></label>
				<button class="primary" disabled={busy}>Catat akses</button>
			</form>{/if}
		<table>
			<thead
				><tr
					><th>Sistem</th><th>Akun</th><th>Cakupan</th><th>Pemberian</th><th>Status / pencabutan</th
					></tr
				></thead
			><tbody>
				{#each items as entry (entry.id)}<tr
						><td>{entry.systemName}<br />{entry.kind}</td><td>{entry.accountIdentifier}</td><td
							>{entry.accessScope}</td
						>
						<td>{entry.grantedBy.name} · {new Date(entry.grantedAt).toLocaleString('id-ID')}</td>
						<td
							>{#if entry.revokedAt}Dicabut · {entry.revokedBy?.name} · {new Date(
									entry.revokedAt
								).toLocaleString('id-ID')} · {entry.revocationRef}
							{:else}<span class="badge">Aktif</span>
								<form autocomplete="off" onsubmit={(e) => submit(e, entry.id)}>
									<label
										>Ref. pencabutan<input name="revocationRef" required maxlength="150" /></label
									><button disabled={busy}>Catat pencabutan</button>
								</form>{/if}</td
						></tr
					>
				{:else}<tr><td colspan="5">{ready ? 'Belum ada akses tercatat.' : 'Memuat akses…'}</td></tr
					>{/each}
			</tbody>
		</table>
	</section>
</div>
