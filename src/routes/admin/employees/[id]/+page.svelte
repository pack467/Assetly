<script lang="ts">
	import AccessMatrix from './AccessMatrix.svelte';
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import { masterOptions, type Option } from '$lib/client/cmdb';
	import {
		AssetStatusLabels,
		CustodyEndLabels,
		CustodyStateLabels,
		RoleLabels,
		type AssetStatusKey
	} from '$lib/shared/enums';

	interface EmployeeDetail {
		id: string;
		name: string;
		email: string;
		role: keyof typeof RoleLabels;
		isActive: boolean;
		employeeCode: string | null;
		jobTitle: string | null;
		departmentId: string | null;
		department: { id: string; code: string; name: string; isActive: boolean } | null;
		activeCustodyCount: number;
		updatedAt: string;
	}

	interface AssignmentRecord {
		id: string;
		state: keyof typeof CustodyStateLabels;
		assignedAt: string;
		endedAt: string | null;
		endReason: keyof typeof CustodyEndLabels | null;
		asset: {
			id: string;
			code: string;
			name: string;
			serialNumber: string | null;
			status: AssetStatusKey;
			category?: { id: string; name: string };
		};
		issueDocument: { id: string; documentNo: string; issuedAt: string } | null;
		returnDocument: { id: string; documentNo: string; issuedAt: string } | null;
	}

	let employee = $state<EmployeeDetail | null>(null);
	let assignments = $state<AssignmentRecord[]>([]);
	let departments = $state<Option[]>([]);
	let loading = $state(true);
	let saving = $state(false);
	let errorMsg = $state('');
	let successMsg = $state('');

	let employeeCode = $state('');
	let jobTitle = $state('');
	let departmentId = $state('');

	async function loadDetail() {
		loading = true;
		errorMsg = '';
		try {
			const [empRes, deptOpts] = await Promise.all([
				fetch(`/api/v1/employees/${encodeURIComponent(page.params.id ?? '')}`),
				masterOptions('departments/lookup')
			]);
			departments = deptOpts;
			const data = await empRes.json();
			if (!empRes.ok) {
				errorMsg = data?.error?.message || 'Gagal memuat profil karyawan.';
				return;
			}
			employee = data.employee;
			assignments = data.assignments ?? [];
			employeeCode = data.employee.employeeCode ?? '';
			jobTitle = data.employee.jobTitle ?? '';
			departmentId = data.employee.departmentId ?? '';
		} catch {
			errorMsg = 'Terjadi kesalahan jaringan saat memuat profil karyawan.';
		} finally {
			loading = false;
		}
	}

	async function handleSaveProfile(e: SubmitEvent) {
		e.preventDefault();
		if (!employee) return;
		saving = true;
		errorMsg = '';
		successMsg = '';
		try {
			const res = await fetch(`/api/v1/employees/${encodeURIComponent(employee.id)}`, {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					employeeCode: employeeCode.trim() ? employeeCode.trim() : null,
					jobTitle: jobTitle.trim() ? jobTitle.trim() : null,
					departmentId: departmentId || null,
					expectedUpdatedAt: employee.updatedAt
				})
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal menyimpan profil karyawan.';
				return;
			}
			employee = data.employee;
			employeeCode = data.employee.employeeCode ?? '';
			jobTitle = data.employee.jobTitle ?? '';
			departmentId = data.employee.departmentId ?? '';
			successMsg = 'Profil karyawan berhasil diperbarui.';
		} catch {
			errorMsg = 'Terjadi kesalahan jaringan saat menyimpan profil.';
		} finally {
			saving = false;
		}
	}

	const profileReadyForCustody = $derived(
		Boolean(
			employee?.isActive &&
			employee?.employeeCode?.trim() &&
			employee?.jobTitle?.trim() &&
			employee?.departmentId &&
			employee?.department?.isActive !== false
		)
	);

	onMount(() => {
		loadDetail();
	});
</script>

<div class="space-y-6">
	<div class="flex flex-wrap items-center justify-between gap-3">
		<div>
			<a
				href="/admin/users"
				class="text-xs font-semibold text-slate-600 underline hover:text-slate-900"
			>
				← Kembali ke Daftar User &amp; Sesi
			</a>
			<h1 class="mt-1 text-2xl font-bold text-slate-900">
				Profil Karyawan &amp; Riwayat Custody Inventaris
			</h1>
			<p class="mt-0.5 text-sm text-slate-600">
				Kelola NIK perusahaan, jabatan, dan departemen aktif sebagai syarat penyerahan alokasi tetap
				(BAST-S).
			</p>
		</div>
		{#if employee}
			<a
				href={`/admin/custody?employeeId=${encodeURIComponent(employee.id)}`}
				class="rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
			>
				Kelola Custody Karyawan Ini →
			</a>
		{/if}
	</div>

	{#if errorMsg}
		<div class="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
			{errorMsg}
		</div>
	{/if}
	{#if successMsg}
		<div class="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
			{successMsg}
		</div>
	{/if}

	{#if loading}
		<div class="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-500">
			Memuat profil karyawan...
		</div>
	{:else if employee}
		{#key employee.id}<AccessMatrix employeeId={employee.id} active={employee.isActive} />{/key}
		<div class="grid grid-cols-1 gap-6 lg:grid-cols-3">
			<form
				onsubmit={handleSaveProfile}
				class="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-xs lg:col-span-1"
			>
				<div class="flex items-start justify-between gap-2">
					<div>
						<h2 class="text-base font-bold text-slate-900">{employee.name}</h2>
						<div class="text-xs text-slate-500">
							{employee.email} · {RoleLabels[employee.role]}
						</div>
					</div>
					<span
						class="rounded-full px-2.5 py-0.5 text-xs font-semibold {employee.isActive
							? 'bg-emerald-100 text-emerald-800'
							: 'bg-slate-200 text-slate-700'}"
					>
						{employee.isActive ? 'Aktif' : 'Nonaktif'}
					</span>
				</div>

				<div
					class="rounded-lg border p-2.5 text-xs {profileReadyForCustody
						? 'border-emerald-200 bg-emerald-50 text-emerald-900'
						: 'border-amber-200 bg-amber-50 text-amber-950'}"
				>
					{#if profileReadyForCustody}
						<strong>Siap Menerima Alokasi Tetap:</strong> NIK, jabatan, dan departemen aktif sudah lengkap.
					{:else}
						<strong>Profil Belum Lengkap untuk Custody:</strong> Pastikan akun aktif, memiliki NIK perusahaan,
						jabatan, dan departemen aktif sebelum menerbitkan BAST-S.
					{/if}
				</div>

				<div>
					<label for="emp-code" class="block text-xs font-semibold text-slate-700">
						NIK / Kode Karyawan Internal Perusahaan
					</label>
					<input
						id="emp-code"
						type="text"
						maxlength="60"
						bind:value={employeeCode}
						placeholder="Mis. 001428 atau EMP-2026-041"
						class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm focus:border-slate-900 focus:outline-none"
					/>
					<p class="mt-1 text-[11px] text-slate-500">
						Angka nol di depan tetap dipertahankan; unik tanpa membedakan huruf besar/kecil.
					</p>
				</div>

				<div>
					<label for="emp-title" class="block text-xs font-semibold text-slate-700">
						Jabatan (Job Title)
					</label>
					<input
						id="emp-title"
						type="text"
						maxlength="120"
						bind:value={jobTitle}
						placeholder="Mis. Supervisor Operasional"
						class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-slate-900 focus:outline-none"
					/>
				</div>

				<div>
					<label for="emp-dept" class="block text-xs font-semibold text-slate-700">
						Departemen Aktif
					</label>
					<select
						id="emp-dept"
						bind:value={departmentId}
						class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:border-slate-900 focus:outline-none"
					>
						<option value="">-- Belum ditetapkan --</option>
						{#each departments as dept (dept.id)}
							<option value={dept.id}>{dept.name} ({dept.code})</option>
						{/each}
					</select>
				</div>

				<button
					type="submit"
					disabled={saving}
					class="w-full rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
				>
					{saving ? 'Menyimpan...' : 'Simpan Profil Karyawan'}
				</button>
			</form>

			<div class="space-y-4 lg:col-span-2">
				<div class="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
					<div class="flex items-center justify-between">
						<h2 class="text-base font-bold text-slate-900">
							Daftar Aset Pegangan &amp; Riwayat BAST ({assignments.length})
						</h2>
						<span class="rounded-full bg-teal-100 px-2.5 py-0.5 text-xs font-bold text-teal-900">
							{employee.activeCustodyCount} Aktif Dipegang
						</span>
					</div>

					{#if assignments.length === 0}
						<p class="mt-4 text-sm text-slate-500">
							Belum ada aset alokasi tetap yang tercatat untuk karyawan ini.
						</p>
					{:else}
						<div class="mt-4 divide-y divide-slate-200">
							{#each assignments as asg (asg.id)}
								<div class="flex flex-wrap items-start justify-between gap-3 py-3.5 text-sm">
									<div class="space-y-1">
										<div class="flex flex-wrap items-center gap-2">
											<span class="font-mono font-bold text-slate-900">{asg.asset.code}</span>
											<span class="font-semibold text-slate-900">{asg.asset.name}</span>
											<span
												class="rounded-full px-2.5 py-0.5 text-xs font-semibold {asg.state ===
												'CLOSED'
													? 'bg-slate-100 text-slate-700'
													: asg.state === 'IN_SERVICE'
														? 'bg-amber-100 text-amber-900'
														: 'bg-teal-100 text-teal-900'}"
											>
												{CustodyStateLabels[asg.state]}
											</span>
											<span class="text-xs text-slate-500">
												Status Aset: {AssetStatusLabels[asg.asset.status]}
											</span>
										</div>
										<div class="text-xs text-slate-500">
											Diserahkan: {new Date(asg.assignedAt).toLocaleString('id-ID')}
											{#if asg.endedAt}
												· Ditutup: {new Date(asg.endedAt).toLocaleString('id-ID')}
												({asg.endReason ? CustodyEndLabels[asg.endReason] : '-'})
											{/if}
										</div>
									</div>

									<div class="flex flex-wrap items-center gap-2">
										{#if asg.issueDocument}
											<a
												href={`/api/v1/custody-documents/${asg.issueDocument.id}/pdf`}
												target="_blank"
												rel="noreferrer"
												class="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-800 hover:bg-slate-100"
											>
												PDF {asg.issueDocument.documentNo}
											</a>
										{/if}
										{#if asg.returnDocument}
											<a
												href={`/api/v1/custody-documents/${asg.returnDocument.id}/pdf`}
												target="_blank"
												rel="noreferrer"
												class="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-800 hover:bg-slate-100"
											>
												PDF {asg.returnDocument.documentNo}
											</a>
										{/if}
										<a
											href={`/admin/custody/${asg.id}`}
											class="rounded-lg bg-slate-900 px-3 py-1 text-xs font-semibold text-white hover:bg-slate-800"
										>
											Detail Custody →
										</a>
									</div>
								</div>
							{/each}
						</div>
					{/if}
				</div>
			</div>
		</div>
	{/if}
</div>
