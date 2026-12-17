<script lang="ts">
	import './clearance.css';
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { adminRequest, masterOptions, type Option } from '$lib/client/cmdb';
	type Employee = {
		id: string;
		name: string;
		employeeCode: string | null;
		departmentId: string | null;
		email: string;
	};
	type Case = {
		id: string;
		state: string;
		reason: string;
		openedAt: string;
		employee: Employee;
		toDepartment: Option | null;
		documentNo?: string;
	};
	let stateFilter = $state(''),
		reasonFilter = $state(''),
		search = $state(''),
		error = $state(''),
		busy = $state(false),
		creating = $state(false);
	let employees = $state<Employee[]>([]),
		employeeId = $state(''),
		query = $state(''),
		reason = $state('RESIGN'),
		toDepartmentId = $state('');
	let departments = $state<Option[]>([]),
		cases = $state<Case[]>([]),
		n = $state(1),
		pages = $state(0);
	let selected = $derived(employees.find((v) => v.id === employeeId));
	async function load(index = 1) {
		const params = new URLSearchParams({ page: String(index) });
		if (stateFilter) params.set('state', stateFilter);
		if (reasonFilter) params.set('reason', reasonFilter);
		if (search) params.set('search', search);
		const data = await adminRequest('clearances?' + params);
		cases = data.items;
		n = index;
		pages = data.pagination.totalPages;
	}
	async function run(task: () => Promise<void>) {
		if (busy) return;
		busy = true;
		error = '';
		try {
			await task();
		} catch (e) {
			error = String(e);
		} finally {
			busy = false;
		}
	}
	async function lookup() {
		employeeId = '';
		toDepartmentId = '';
		employees = (
			await adminRequest('employees?isActive=true&pageSize=100&search=' + encodeURIComponent(query))
		).items;
		if (!employees.length) error = 'Tidak ditemukan karyawan aktif.';
	}
	async function create() {
		const { id } = await adminRequest('clearances', 'POST', {
			clientOpId: crypto.randomUUID(),
			employeeId,
			reason,
			toDepartmentId: reason === 'RESIGN' ? null : toDepartmentId
		});
		await goto('/admin/clearances/' + id);
	}
	onMount(() => {
		void run(async () => {
			await load();
			departments = await masterOptions('departments/lookup');
			const employee = new URLSearchParams(location.search).get('employeeId');
			if (employee) {
				creating = true;
				employees = [(await adminRequest('employees/' + encodeURIComponent(employee))).employee];
				employeeId = employee;
			}
		});
	});
</script>

<div class="clr">
	<div class="bar justify-between">
		<h1>IT Clearance</h1>
		<button class="primary" onclick={() => (creating = !creating)}
			>{creating ? 'Tutup formulir' : '+ Buka kasus'}</button
		>
	</div>
	{#if error}<div role="alert">{error}</div>{/if}
	{#if creating}
		<section>
			<h2>Kasus baru</h2>
			<p>Membuka kasus langsung memblokir pinjaman, alokasi aset, seat personal dan akses baru.</p>
			<form
				onsubmit={(e) => {
					e.preventDefault();
					void run(lookup);
				}}
			>
				<label>Nama atau NIK<input bind:value={query} /></label><button disabled={busy}
					>Cari karyawan aktif</button
				>
			</form>
			<form
				class="mt-4"
				onsubmit={(e) => {
					e.preventDefault();
					void run(create);
				}}
			>
				<label
					>Karyawan<select bind:value={employeeId} required onchange={() => (toDepartmentId = '')}
						><option value="">Pilih karyawan</option>{#each employees as emp (emp.id)}<option
								value={emp.id}>{emp.name} · {emp.employeeCode ?? emp.email}</option
							>{/each}</select
					></label
				>
				<label
					>Jenis<select bind:value={reason}
						><option value="RESIGN">Resign</option><option value="TRANSFER">Mutasi</option></select
					></label
				>
				{#if reason === 'TRANSFER'}<label
						>Departemen tujuan<select bind:value={toDepartmentId} required
							><option value="">Pilih departemen</option
							>{#each departments.filter((v) => v.id !== selected?.departmentId) as d (d.id)}<option
									value={d.id}>{d.name}</option
								>{/each}</select
						></label
					>{/if}
				<button class="primary" disabled={busy || !selected}>Buka dan blokir tanggungan baru</button
				>
			</form>
		</section>
	{/if}
	<section>
		<form
			onsubmit={(e) => {
				e.preventDefault();
				void run(() => load());
			}}
		>
			<label>Pencarian karyawan<input bind:value={search} placeholder="Nama atau NIK" /></label>
			<label
				>Status<select bind:value={stateFilter}
					><option value="">Semua</option><option>OPEN</option><option>FINALIZED</option><option
						>CANCELLED</option
					></select
				></label
			>
			<label
				>Jenis<select bind:value={reasonFilter}
					><option value="">Semua</option><option value="RESIGN">Resign</option><option
						value="TRANSFER">Mutasi</option
					></select
				></label
			>
			<button disabled={busy}>Terapkan</button>
		</form>
		<table>
			<thead
				><tr><th>Karyawan</th><th>Jenis</th><th>Dibuka</th><th>Status</th><th>Dokumen</th></tr
				></thead
			>
			<tbody
				>{#each cases as row (row.id)}
					<tr
						><td
							><a href={'/admin/clearances/' + row.id}
								>{row.employee.name} · {row.employee.employeeCode ?? '—'}</a
							></td
						><td>{row.reason} {row.toDepartment?.name ?? ''}</td><td
							>{new Date(row.openedAt).toLocaleString('id-ID')}</td
						><td><span class="badge">{row.state}</span></td><td>{row.documentNo ?? '—'}</td></tr
					>
				{:else}<tr><td colspan="5">{busy ? 'Memuat…' : 'Tidak ada kasus.'}</td></tr>{/each}</tbody
			>
		</table>
		<div class="bar">
			<button disabled={busy || n <= 1} onclick={() => run(() => load(n - 1))}>Sebelumnya</button
			>Halaman {n}<button disabled={busy || n >= pages} onclick={() => run(() => load(n + 1))}
				>Berikutnya</button
			>
		</div>
	</section>
</div>
