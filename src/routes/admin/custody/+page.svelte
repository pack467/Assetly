<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import CustodyCamera from '$lib/components/CustodyCamera.svelte';
	import {
		AssetStatusLabels,
		CustodyEndLabels,
		CustodyStateLabels,
		type AssetStatusKey
	} from '$lib/shared/enums';

	interface EmployeeOption {
		id: string;
		name: string;
		email: string;
		isActive: boolean;
		employeeCode: string | null;
		jobTitle: string | null;
		departmentId: string | null;
		department: { id: string; code: string; name: string; isActive: boolean } | null;
	}

	interface AvailableAssetOption {
		id: string;
		code: string;
		name: string;
		serialNumber: string | null;
		status: AssetStatusKey;
		version: number;
		category: { id: string; name: string };
		accessories: Array<{ id?: string; name: string; quantity: number }>;
	}

	interface AssignmentListItem {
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
		employee: {
			id: string;
			name: string;
			employeeCode: string | null;
			jobTitle: string | null;
			department?: { code: string; name: string } | null;
		};
		issueDocument: { id: string; documentNo: string } | null;
		returnDocument: { id: string; documentNo: string } | null;
	}

	let assignments = $state<AssignmentListItem[]>([]);
	let employees = $state<EmployeeOption[]>([]);
	let availableAssets = $state<AvailableAssetOption[]>([]);
	let loading = $state(true);
	let errorMsg = $state('');
	let successMsg = $state('');

	let filterSearch = $state('');
	let filterState = $state('');
	let filterOpenOnly = $state<'true' | 'false' | ''>('true');
	let filterEmployeeId = $state('');
	let filterAssetId = $state('');
	let currentPage = $state(1);
	let totalPages = $state(1);
	let totalItems = $state(0);

	// Form serah aset tetap (ISSUE -> BAST-S)
	let showIssueForm = $state(false);
	let selectedEmployeeId = $state('');
	let selectedAssetId = $state('');
	let issueEvidenceId = $state<string | null>(null);
	let issueLocationId = $state<string | null>(null);
	let issueNote = $state('');
	let issueAccessories = $state<Array<{ name: string; maxQty: number; deliveredQty: number }>>([]);
	let issueClientOpId = $state<string>(crypto.randomUUID());
	let issuing = $state(false);
	let newlyIssuedDoc = $state<{
		assignmentId: string;
		documentId: string;
		documentNo: string;
	} | null>(null);

	const selectedEmployee = $derived(employees.find((emp) => emp.id === selectedEmployeeId) ?? null);
	const selectedAsset = $derived(availableAssets.find((ast) => ast.id === selectedAssetId) ?? null);
	const selectedEmployeeProfileReady = $derived(
		Boolean(
			selectedEmployee &&
			selectedEmployee.isActive &&
			selectedEmployee.employeeCode?.trim() &&
			selectedEmployee.jobTitle?.trim() &&
			selectedEmployee.departmentId &&
			selectedEmployee.department?.isActive !== false
		)
	);

	function syncIssueAccessories(assetId: string) {
		const target = availableAssets.find((a) => a.id === assetId);
		issueEvidenceId = null;
		issueLocationId = null;
		issueClientOpId = crypto.randomUUID();
		issueAccessories = (target?.accessories ?? []).map((acc) => ({
			name: acc.name,
			maxQty: acc.quantity,
			deliveredQty: acc.quantity
		}));
	}

	async function loadAssignments(targetPage = currentPage) {
		loading = true;
		try {
			const qs = new URLSearchParams({
				page: String(Math.max(1, targetPage)),
				pageSize: '20'
			});
			if (filterSearch.trim()) qs.set('search', filterSearch.trim());
			if (filterState) qs.set('state', filterState);
			if (filterOpenOnly) qs.set('openOnly', filterOpenOnly);
			if (filterEmployeeId) qs.set('employeeId', filterEmployeeId);
			if (filterAssetId) qs.set('assetId', filterAssetId);

			const res = await fetch(`/api/v1/asset-assignments?${qs.toString()}`);
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal memuat daftar alokasi custody.';
				return;
			}
			assignments = data.items ?? [];
			currentPage = data.pagination?.page ?? targetPage;
			totalPages = data.pagination?.totalPages ?? 1;
			totalItems = data.pagination?.total ?? assignments.length;
		} catch {
			errorMsg = 'Terjadi kesalahan jaringan saat memuat daftar custody.';
		} finally {
			loading = false;
		}
	}

	async function loadFormOptions() {
		try {
			const [empRes, assetRes] = await Promise.all([
				fetch('/api/v1/employees?isActive=true&pageSize=100'),
				fetch('/api/v1/assets?status=AVAILABLE&pageSize=100')
			]);
			if (empRes.ok) {
				const empJson = await empRes.json();
				employees = empJson.items ?? [];
			}
			if (assetRes.ok) {
				const assetJson = await assetRes.json();
				availableAssets = assetJson.items ?? [];
			}
		} catch {
			// Abaikan kegagalan sementara prapemuatan opsi
		}
	}

	async function handleIssueSubmit(e: SubmitEvent) {
		e.preventDefault();
		if (!selectedAsset || !selectedEmployee || !issueEvidenceId) {
			errorMsg =
				'Pilih karyawan, barang tersedia, dan ambil foto kamera penyerahan terlebih dahulu.';
			return;
		}
		issuing = true;
		errorMsg = '';
		successMsg = '';
		newlyIssuedDoc = null;
		try {
			const res = await fetch('/api/v1/asset-assignments', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					clientOpId: issueClientOpId,
					assetId: selectedAsset.id,
					assetVersion: selectedAsset.version,
					employeeId: selectedEmployee.id,
					locationId: issueLocationId,
					condition: 'NORMAL',
					evidenceId: issueEvidenceId,
					accessories: issueAccessories.map((a) => ({
						name: a.name,
						deliveredQty: a.deliveredQty,
						condition: 'NORMAL'
					})),
					note: issueNote.trim() || null
				})
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal memproses penyerahan alokasi tetap.';
				if (res.status === 409 || res.status === 422) {
					issueClientOpId = crypto.randomUUID();
					await loadFormOptions();
				}
				return;
			}

			const issueDoc = data.assignment?.issueDocument;
			if (issueDoc) {
				newlyIssuedDoc = {
					assignmentId: data.assignment.id,
					documentId: issueDoc.id,
					documentNo: issueDoc.documentNo
				};
			}
			successMsg = `Aset ${data.assignment.asset.code} berhasil diserahkan tetap kepada ${data.assignment.employee.name} (${issueDoc?.documentNo ?? 'BAST-S'}).`;
			selectedAssetId = '';
			issueEvidenceId = null;
			issueLocationId = null;
			issueNote = '';
			issueAccessories = [];
			issueClientOpId = crypto.randomUUID();
			showIssueForm = false;
			await Promise.all([loadAssignments(1), loadFormOptions()]);
		} catch {
			errorMsg =
				'Koneksi terputus sebelum konfirmasi server diterima. Anda dapat menekan Kirim kembali tanpa membuat BAST ganda.';
		} finally {
			issuing = false;
		}
	}

	onMount(() => {
		const qEmp = page.url.searchParams.get('employeeId');
		const qAsset = page.url.searchParams.get('assetId');
		if (qEmp) {
			filterEmployeeId = qEmp;
			selectedEmployeeId = qEmp;
			filterOpenOnly = '';
		}
		if (qAsset) {
			filterAssetId = qAsset;
			filterOpenOnly = '';
		}
		loadAssignments(1);
		loadFormOptions();
	});
</script>

<div class="space-y-6">
	<div class="flex flex-wrap items-start justify-between gap-4">
		<div>
			<h1 class="text-2xl font-bold text-slate-900">
				Alokasi Tetap Karyawan (Custody) &amp; BAST PDF
			</h1>
			<p class="mt-1 text-sm text-slate-600">
				Catat penyerahan perangkat pegangan tetap (`BAST-S`), servis sementara, dan penarikan fisik
				(`BAST-K`) dengan bukti kamera ber-watermark.
			</p>
		</div>
		<button
			type="button"
			onclick={() => {
				showIssueForm = !showIssueForm;
				if (showIssueForm) loadFormOptions();
			}}
			class="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800"
		>
			{showIssueForm ? 'Tutup Form Serah' : '+ Serahkan Aset Tetap (BAST-S)'}
		</button>
	</div>

	{#if errorMsg}
		<div class="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
			{errorMsg}
		</div>
	{/if}
	{#if successMsg}
		<div
			class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900"
		>
			<span>{successMsg}</span>
			{#if newlyIssuedDoc}
				<div class="flex items-center gap-2">
					<a
						href={`/api/v1/custody-documents/${newlyIssuedDoc.documentId}/pdf`}
						target="_blank"
						rel="noreferrer"
						class="rounded-lg bg-emerald-800 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-900"
					>
						Cetak / Unduh {newlyIssuedDoc.documentNo} (PDF A4)
					</a>
					<a
						href={`/admin/custody/${newlyIssuedDoc.assignmentId}`}
						class="rounded-lg border border-emerald-700 bg-white px-3 py-1.5 text-xs font-semibold text-emerald-900"
					>
						Buka Detail →
					</a>
				</div>
			{/if}
		</div>
	{/if}

	{#if showIssueForm}
		<form
			onsubmit={handleIssueSubmit}
			class="space-y-4 rounded-xl border border-slate-300 bg-white p-5 shadow-xs"
		>
			<h2 class="text-base font-bold text-slate-900">
				Penyerahan Awal Aset Pegangan Karyawan (Terbit BAST-S)
			</h2>

			<div class="grid grid-cols-1 gap-4 md:grid-cols-2">
				<div>
					<label for="iss-emp" class="block text-xs font-semibold text-slate-700">
						Karyawan Penerima
					</label>
					<select
						id="iss-emp"
						required
						bind:value={selectedEmployeeId}
						class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
					>
						<option value="">-- Pilih karyawan aktif --</option>
						{#each employees as emp (emp.id)}
							<option value={emp.id}>
								{emp.name}
								{emp.employeeCode ? ` · NIK ${emp.employeeCode}` : ' · (Profil belum lengkap)'}
								{emp.department ? ` · ${emp.department.name}` : ''}
							</option>
						{/each}
					</select>
					{#if selectedEmployee && !selectedEmployeeProfileReady}
						<div
							class="mt-2 rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-950"
						>
							Profil karyawan belum memiliki NIK, jabatan, atau departemen aktif.
							<a href={`/admin/employees/${selectedEmployee.id}`} class="ml-1 font-bold underline">
								Lengkapi Profil Karyawan →
							</a>
						</div>
					{/if}
				</div>

				<div>
					<label for="iss-ast" class="block text-xs font-semibold text-slate-700">
						Barang Tersedia (`AVAILABLE`)
					</label>
					<select
						id="iss-ast"
						required
						bind:value={selectedAssetId}
						onchange={() => syncIssueAccessories(selectedAssetId)}
						class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
					>
						<option value="">-- Pilih barang tersedia --</option>
						{#each availableAssets as ast (ast.id)}
							<option value={ast.id}>
								{ast.code} — {ast.name} ({ast.category.name}){ast.serialNumber
									? ` · SN: ${ast.serialNumber}`
									: ''}
							</option>
						{/each}
					</select>
				</div>
			</div>

			{#if selectedAsset}
				{#if issueAccessories.length > 0}
					<div class="rounded-lg border border-slate-200 bg-slate-50 p-3">
						<div class="text-xs font-semibold text-slate-800">
							Checklist Kelengkapan Standar (Dibekukan ke Snapshot BAST-S)
						</div>
						<div class="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
							{#each issueAccessories as acc, idx (acc.name)}
								<div
									class="flex items-center justify-between rounded-lg bg-white px-3 py-2 text-xs border border-slate-200"
								>
									<span class="font-medium text-slate-800">
										{acc.name} <span class="text-slate-500">(Standar: {acc.maxQty})</span>
									</span>
									<label class="flex items-center gap-1.5">
										<span class="text-slate-600">Diserahkan:</span>
										<input
											type="number"
											min="0"
											max={acc.maxQty}
											bind:value={issueAccessories[idx].deliveredQty}
											class="w-16 rounded border border-slate-300 px-2 py-1 text-center font-semibold"
										/>
									</label>
								</div>
							{/each}
						</div>
					</div>
				{/if}

				<CustodyCamera
					purpose="CUSTODY_ISSUE"
					actionLabel="SERAH CUSTODY (BAST-S)"
					buttonLabel="Buka Kamera Bukti Serah Aset"
					asset={{ code: selectedAsset.code, name: selectedAsset.name }}
					capturedEvidenceId={issueEvidenceId}
					oncaptured={({ evidenceId, locationId }) => {
						issueEvidenceId = evidenceId;
						issueLocationId = locationId;
					}}
				/>
			{/if}

			<div>
				<label for="iss-note" class="block text-xs font-semibold text-slate-700">
					Catatan Penyerahan (Opsional)
				</label>
				<input
					id="iss-note"
					type="text"
					maxlength="1000"
					bind:value={issueNote}
					placeholder="Mis. Perangkat kerja harian beserta adaptor asli"
					class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
				/>
			</div>

			<div class="flex justify-end gap-2">
				<button
					type="button"
					onclick={() => (showIssueForm = false)}
					class="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700"
				>
					Batal
				</button>
				<button
					type="submit"
					disabled={issuing || !selectedEmployeeProfileReady || !selectedAsset || !issueEvidenceId}
					class="rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
				>
					{issuing ? 'Memproses & Menerbitkan BAST-S...' : 'Serahkan Aset & Terbitkan BAST-S'}
				</button>
			</div>
		</form>
	{/if}

	<!-- FILTER DAFTAR CUSTODY -->
	<form
		onsubmit={(e) => {
			e.preventDefault();
			loadAssignments(1);
		}}
		class="grid grid-cols-1 gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-xs md:grid-cols-5"
	>
		<div class="md:col-span-2">
			<label for="cf-q" class="block text-xs font-medium text-slate-600">
				Cari Kode / Nama Barang / SN / Nama / NIK Karyawan
			</label>
			<input
				id="cf-q"
				type="text"
				bind:value={filterSearch}
				placeholder="Mis. AST-0001 atau Budi atau 001428"
				class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
			/>
		</div>
		<div>
			<label for="cf-state" class="block text-xs font-medium text-slate-600">State Custody</label>
			<select
				id="cf-state"
				bind:value={filterState}
				class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
			>
				<option value="">Semua State</option>
				{#each Object.entries(CustodyStateLabels) as [key, label] (key)}
					<option value={key}>{label}</option>
				{/each}
			</select>
		</div>
		<div>
			<label for="cf-open" class="block text-xs font-medium text-slate-600">Cakupan</label>
			<select
				id="cf-open"
				bind:value={filterOpenOnly}
				class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
			>
				<option value="true">Hanya Custody Terbuka</option>
				<option value="">Semua (Termasuk Riwayat)</option>
				<option value="false">Hanya yang Sudah Ditutup</option>
			</select>
		</div>
		<div class="flex items-end gap-2">
			<button
				type="submit"
				class="w-full rounded-lg bg-slate-900 px-4 py-1.5 text-sm font-semibold text-white hover:bg-slate-800"
			>
				Filter ({totalItems})
			</button>
			{#if filterEmployeeId || filterAssetId}
				<button
					type="button"
					onclick={() => {
						filterEmployeeId = '';
						filterAssetId = '';
						loadAssignments(1);
					}}
					class="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700"
				>
					Reset
				</button>
			{/if}
		</div>
	</form>

	<!-- TABEL DAFTAR CUSTODY -->
	<div class="rounded-xl border border-slate-200 bg-white shadow-xs">
		<div class="overflow-x-auto">
			<table class="w-full text-left text-sm">
				<thead class="border-b border-slate-200 bg-slate-50 text-xs uppercase text-slate-500">
					<tr>
						<th class="px-4 py-3">Aset</th>
						<th class="px-4 py-3">Karyawan Pemegang</th>
						<th class="px-4 py-3">Status Custody &amp; Aset</th>
						<th class="px-4 py-3">Dokumen BAST</th>
						<th class="px-4 py-3 text-right">Aksi</th>
					</tr>
				</thead>
				<tbody class="divide-y divide-slate-200">
					{#if loading}
						<tr>
							<td colspan="5" class="px-4 py-6 text-center text-slate-500">
								Memuat data alokasi tetap...
							</td>
						</tr>
					{:else if assignments.length === 0}
						<tr>
							<td colspan="5" class="px-4 py-6 text-center text-slate-500">
								Belum ada data alokasi custody yang sesuai filter.
							</td>
						</tr>
					{:else}
						{#each assignments as item (item.id)}
							<tr class="hover:bg-slate-50">
								<td class="px-4 py-3">
									<div class="font-mono font-bold text-slate-900">{item.asset.code}</div>
									<div class="font-medium text-slate-800">{item.asset.name}</div>
									{#if item.asset.serialNumber}
										<div class="font-mono text-xs text-slate-500">
											SN: {item.asset.serialNumber}
										</div>
									{/if}
								</td>
								<td class="px-4 py-3">
									<a
										href={`/admin/employees/${item.employee.id}`}
										class="font-semibold text-slate-900 underline hover:text-teal-800"
									>
										{item.employee.name}
									</a>
									<div class="text-xs text-slate-500">
										NIK: {item.employee.employeeCode ?? '-'} · {item.employee.department?.name ??
											'-'}
									</div>
									<div class="text-xs text-slate-500">{item.employee.jobTitle ?? '-'}</div>
								</td>
								<td class="px-4 py-3">
									<span
										class="rounded-full px-2.5 py-0.5 text-xs font-semibold {item.state === 'CLOSED'
											? 'bg-slate-100 text-slate-700'
											: item.state === 'IN_SERVICE'
												? 'bg-amber-100 text-amber-900'
												: item.state === 'READY_FOR_HANDOFF'
													? 'bg-blue-100 text-blue-900'
													: 'bg-teal-100 text-teal-900'}"
									>
										{CustodyStateLabels[item.state]}
									</span>
									<div class="mt-1 text-xs text-slate-500">
										Aset: {AssetStatusLabels[item.asset.status]}
									</div>
									{#if item.endReason}
										<div class="text-xs text-slate-500">
											Akhir: {CustodyEndLabels[item.endReason]}
										</div>
									{/if}
								</td>
								<td class="px-4 py-3 space-y-1 text-xs">
									{#if item.issueDocument}
										<div>
											<a
												href={`/api/v1/custody-documents/${item.issueDocument.id}/pdf`}
												target="_blank"
												rel="noreferrer"
												class="font-mono font-semibold text-teal-800 underline"
											>
												{item.issueDocument.documentNo}
											</a>
										</div>
									{/if}
									{#if item.returnDocument}
										<div>
											<a
												href={`/api/v1/custody-documents/${item.returnDocument.id}/pdf`}
												target="_blank"
												rel="noreferrer"
												class="font-mono font-semibold text-blue-800 underline"
											>
												{item.returnDocument.documentNo}
											</a>
										</div>
									{/if}
								</td>
								<td class="px-4 py-3 text-right whitespace-nowrap">
									<a
										href={`/admin/custody/${item.id}`}
										class="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
									>
										Kelola / Detail →
									</a>
								</td>
							</tr>
						{/each}
					{/if}
				</tbody>
			</table>
		</div>

		{#if totalPages > 1}
			<div class="flex items-center justify-between border-t border-slate-200 px-4 py-3 text-xs">
				<span>Halaman {currentPage} dari {totalPages}</span>
				<div class="flex gap-2">
					<button
						type="button"
						disabled={currentPage <= 1}
						onclick={() => loadAssignments(currentPage - 1)}
						class="rounded-lg border border-slate-300 bg-white px-3 py-1 font-medium text-slate-700 disabled:opacity-50"
					>
						Sebelumnya
					</button>
					<button
						type="button"
						disabled={currentPage >= totalPages}
						onclick={() => loadAssignments(currentPage + 1)}
						class="rounded-lg border border-slate-300 bg-white px-3 py-1 font-medium text-slate-700 disabled:opacity-50"
					>
						Berikutnya
					</button>
				</div>
			</div>
		{/if}
	</div>
</div>
