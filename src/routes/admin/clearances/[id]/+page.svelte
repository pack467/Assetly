<script lang="ts">
	import '../clearance.css';
	import { page } from '$app/state';
	import { onMount } from 'svelte';
	import { adminRequest } from '$lib/client/cmdb';
	type Label = { id: string; name: string; code: string };
	type Case = {
		id: string;
		employeeId: string;
		employee: { name: string; employeeCode: string | null; jobTitle: string | null };
		state: string;
		reason: string;
		version: number;
		fromDepartment: Label | null;
		toDepartment: Label | null;
		cancelReason: string | null;
		documentNo?: string;
	};
	type Check = {
		checkedAt: string;
		clean: boolean;
		openShiftsCount?: number;
		counts: Record<string, number>;
		loans?: { id: string; loanId: string; loan: { status: string }; asset: Label }[];
		custody?: { id: string; state: string; asset: Label }[];
		seats?: { id: string; contract: Label }[];
		deviceSeats?: { id: string; asset: Label; contract: Label }[];
		accounts?: { id: string; systemName: string; accountIdentifier: string; accessScope: string }[];
	};
	let c = $state<Case | null>(null),
		check = $state<Check | null>(null),
		refs = $state<string[]>([]),
		stale = $state(true),
		error = $state(''),
		busy = $state(false),
		loading = $state(false),
		cancelReason = $state(''),
		viewer = $state('');
	const path = () => 'clearances/' + page.params.id;
	let serial = 0;
	async function refresh() {
		if (busy) return;
		const seq = ++serial;
		loading = true;
		try {
			const [data, session] = await Promise.all([
				adminRequest(path() + '/checklist'),
				adminRequest('auth/me')
			]);
			viewer = session.user.id;
			if (seq !== serial || data.clearance.id !== page.params.id) return;
			c = data.clearance;
			check = data.checklist;
			refs = data.snapshot?.references ?? [];
			stale = !navigator.onLine;
		} catch (e) {
			if (seq === serial) {
				stale = true;
				error = String(e);
			}
		} finally {
			if (seq === serial) loading = false;
		}
	}
	function offline() {
		stale = true;
	}
	function focus() {
		if (
			document.visibilityState === 'visible' &&
			(!c || c.id !== page.params.id || c.state === 'OPEN')
		)
			void refresh();
	}
	onMount(() => {
		void refresh();
		const timer = setInterval(focus, 30000);
		window.addEventListener('online', focus);
		window.addEventListener('offline', offline);
		window.addEventListener('focus', focus);
		document.addEventListener('visibilitychange', focus);
		return () => {
			clearInterval(timer);
			window.removeEventListener('online', focus);
			window.removeEventListener('offline', offline);
			window.removeEventListener('focus', focus);
			document.removeEventListener('visibilitychange', focus);
		};
	});
	async function closeCase(final: boolean) {
		if (!c || c.id !== page.params.id || busy || loading || !navigator.onLine || stale) return;
		const impact =
			c.reason === 'RESIGN'
				? 'Akun ITAM akan dinonaktifkan dan seluruh sesi dicabut.'
				: 'Departemen akan dipindahkan ke ' +
					c.toDepartment?.name +
					'. Akun dan sesi tetap aktif. Akses serta seat baru perlu diberikan ulang.';
		if (
			!confirm(
				(final ? impact : 'Pembatalan membuka blokir tanpa memulihkan hak yang sudah dicabut.') +
					' Lanjutkan untuk ' +
					c.employee.name +
					'?'
			)
		)
			return;
		busy = true;
		error = '';
		try {
			await adminRequest(path() + (final ? '/finalize' : '/cancel'), 'POST', {
				clientOpId: crypto.randomUUID(),
				version: c.version,
				...(final ? {} : { cancelReason })
			});
		} catch (e) {
			error = String(e);
		} finally {
			busy = false;
			await refresh();
		}
	}
</script>

<div class="clr">
	<div class="bar justify-between">
		<a href="/admin/clearances">← Semua kasus</a><button
			disabled={busy || loading}
			onclick={() => {
				error = '';
				void refresh();
			}}>Muat ulang</button
		>
	</div>
	{#if error}<div role="alert">{error}</div>{/if}
	{#if stale && !loading}<div role="alert">
			Data belum terverifikasi. Periksa koneksi lalu muat ulang.
		</div>{/if}
	{#if c}
		<section>
			<div class="bar justify-between">
				<h1>{c.employee.name} · {c.reason}</h1>
				<span class="badge">{c.state}</span>
			</div>
			<p>
				NIK {c.employee.employeeCode ?? '—'} · {c.employee.jobTitle ?? '—'} · {c.fromDepartment
					?.name ?? 'Tanpa departemen'}
				{c.toDepartment ? '→ ' + c.toDepartment.name : ''}
			</p>
			{#if check}<p>
					Pemeriksaan server · {new Date(check.checkedAt).toLocaleString('id-ID', {
						timeZone: 'Asia/Jakarta'
					})} WIB
				</p>{/if}
			{#if c.state === 'CANCELLED'}<p>Alasan pembatalan · {c.cancelReason}</p>{/if}
		</section>
		{#if check}
			<div class="grid gap-4 lg:grid-cols-2">
				<section>
					<h2>Pinjaman sementara · {check.counts.loans}</h2>
					{#each check.loans ?? [] as item (item.id)}
						<p>
							<a
								href={item.loan.status === 'ACTIVE'
									? '/m/assets/' + encodeURIComponent(item.asset.code) + '?mode=return'
									: '/admin/loans?loanId=' + item.loanId}
								>{item.asset.code} · {item.asset.name} · {item.loan.status}</a
							>
						</p>
					{/each}
				</section>
				<section>
					<h2>Alokasi tetap · {check.counts.custody}</h2>
					{#each check.custody ?? [] as item (item.id)}<p>
							<a href={'/admin/custody/' + item.id}
								>{item.asset.code} · {item.asset.name} · {item.state}</a
							>
						</p>{/each}
					{#if check.deviceSeats?.length}<p>
							Informasi saja · Seat perangkat tetap melekat setelah pengembalian.
						</p>
						{#each check.deviceSeats as item (item.id)}<p>
								<a href={'/admin/licenses/' + item.contract.id}
									>{item.asset?.code} · {item.contract.name}</a
								>
							</p>{/each}{/if}
				</section>
				<section>
					<h2>Seat lisensi personal · {check.counts.seats}</h2>
					{#each check.seats ?? [] as item (item.id)}<p>
							<a href={'/admin/licenses/' + item.contract.id}
								>{item.contract.code} · {item.contract.name}</a
							>
						</p>{/each}
				</section>
				<section>
					<h2>Akses akun sistem · {check.counts.accounts}</h2>
					{#each check.accounts ?? [] as item (item.id)}<p>
							<a href={'/admin/employees/' + c.employeeId + '#account-accesses'}
								>{item.systemName} · {item.accountIdentifier} · {item.accessScope}</a
							>
						</p>{/each}
				</section>
			</div>
			{#if check.openShiftsCount}<div role="alert">
					Selesaikan {check.openShiftsCount} <a href="/admin/shifts">shift terbuka</a> sebelum resign.
				</div>{/if}
			{#if c.state === 'OPEN'}
				<section>
					<h2>{check.clean ? 'Tanggungan bersih' : 'Masih ada penghalang'}</h2>
					{#if viewer === c.employeeId}<p>Finalisasi harus dilakukan oleh ADMIN lain.</p>{/if}
					<button
						class="primary"
						disabled={!check.clean ||
							!viewer ||
							viewer === c.employeeId ||
							stale ||
							busy ||
							loading}
						onclick={() => closeCase(true)}>Finalisasi dan terbitkan CLR</button
					>
					<form
						class="mt-6"
						onsubmit={(e) => {
							e.preventDefault();
							void closeCase(false);
						}}
					>
						<label
							>Alasan pembatalan<input bind:value={cancelReason} maxlength="150" required /></label
						><button class="danger" disabled={busy || loading || stale}>Batalkan kasus</button>
					</form>
				</section>
			{:else if c.state === 'FINALIZED'}
				<section>
					<h2>{c.documentNo}</h2>
					<p>Referensi · {refs.join(' / ') || '—'}</p>
					<a href={'/api/v1/clearances/' + c.id + '/pdf'} target="_blank" rel="noreferrer"
						>Unduh atau cetak PDF untuk HRD</a
					>
				</section>
			{/if}
		{/if}
	{/if}
</div>
