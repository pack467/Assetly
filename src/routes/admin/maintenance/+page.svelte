<script lang="ts">
	import DeviceSeats from '$lib/components/DeviceSeats.svelte';
	import RmaPanel from './RmaPanel.svelte';
	import CustodyCamera from '$lib/components/CustodyCamera.svelte';
	import { adminRequest, masterOptions, wibDate, type Option } from '$lib/client/cmdb';
	import { onMount } from 'svelte';
	import {
		AssetStatusLabels,
		CustodyStateLabels,
		MaintenanceHandlerLabels,
		MaintenanceKindLabels,
		MaintenanceOutcomeLabels,
		MaintenancePriorityLabels,
		MaintenanceStatusLabels,
		type AssetStatusKey
	} from '$lib/shared/enums';

	interface AssetOption {
		id: string;
		code: string;
		name: string;
		status: AssetStatusKey;
		category?: { id: string; name: string };
	}

	interface MaintenanceTicketRecord {
		activeLicenseSeats?: { code: string; id: string; name: string }[];
		id: string;
		assetId: string;
		kind: keyof typeof MaintenanceKindLabels;
		status: keyof typeof MaintenanceStatusLabels;
		handler: keyof typeof MaintenanceHandlerLabels | null;
		vendorId: string | null;
		vendorName: string | null;
		sentToVendorAt: string | null;
		problem: string;
		priority: number;
		sourceLoanItemId: string | null;
		openedAt: string;
		expectedDoneAt: string | null;
		completedAt: string | null;
		cost: number | null;
		result: string | null;
		outcome: keyof typeof MaintenanceOutcomeLabels | null;
		assignmentId?: string | null;
		custodySummary?: {
			id: string;
			state: keyof typeof CustodyStateLabels;
			assignedAt: string;
			employee: {
				id: string;
				name: string;
				email: string;
				employeeCode: string | null;
				jobTitle: string | null;
			} | null;
		} | null;
		asset: {
			id: string;
			code: string;
			name: string;
			status: AssetStatusKey;
			category: { id: string; name: string; maintenanceIntervalDays: number | null };
			homeLocation: { id: string; name: string } | null;
		};
		openedBy: { id: string; name: string; email: string; role: string };
		sourceLoanItem: {
			id: string;
			damageNote: string | null;
			returnSignedUrl: string | null;
			damageSignedUrl: string | null;
		} | null;
	}

	let tickets = $state<MaintenanceTicketRecord[]>([]);
	let assets = $state<AssetOption[]>([]);
	let loading = $state(true);
	let errorMsg = $state('');
	let successMsg = $state('');

	// Filter daftar
	let filterStatus = $state('');
	let filterKind = $state('');
	let filterSearch = $state('');

	// Form buka tiket baru
	let showCreateForm = $state(false);
	let newAssetId = $state('');
	let newKind = $state<'REPAIR' | 'PERIODIC'>('REPAIR');
	let newPriority = $state(2);
	let newProblem = $state('');
	let newExpectedDone = $state('');
	let creating = $state(false);

	// Panel aksi Mulai Pengerjaan
	let activeStartId = $state<string | null>(null);
	let startHandler = $state<'INTERNAL' | 'VENDOR'>('INTERNAL');
	let vendorId = $state(''),
		claimType = $state(''),
		rmaNumber = $state(''),
		warranty = $state('');
	let vendors = $state<Option[]>([]);
	const field = 'mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm';
	let startSentAt = $state('');
	let startExpectedDone = $state('');
	let startAssignmentId = $state<string | null>(null);
	let startCustodyHolderLabel = $state('');
	let startServiceInEvidenceId = $state<string | null>(null);
	let startServiceInLocationId = $state<string | null>(null);
	let startServiceInNote = $state('');
	let startClientOpId = $state<string>(crypto.randomUUID());
	let starting = $state(false);

	// Panel aksi Selesaikan Perbaikan
	let activeCompleteId = $state<string | null>(null);
	let completeOutcome = $state<'REPAIRED' | 'RETIRED'>('REPAIRED');
	let completeCost = $state<number>();
	let completeResult = $state('');
	let completeDecisionRef = $state('');
	let completeClientOpId = $state<string>(crypto.randomUUID());
	let completing = $state(false);

	async function loadData() {
		loading = true;
		errorMsg = '';
		try {
			const params = new URLSearchParams({ pageSize: '50' });
			if (filterStatus) params.set('status', filterStatus);
			if (filterKind) params.set('kind', filterKind);
			if (filterSearch.trim()) params.set('search', filterSearch.trim());

			const [ticketsRes, assetsRes] = await Promise.all([
				fetch(`/api/v1/maintenance-tickets?${params.toString()}`),
				fetch('/api/v1/assets?pageSize=100')
			]);

			const ticketsJson = await ticketsRes.json();
			if (!ticketsRes.ok) {
				errorMsg = ticketsJson?.error?.message || 'Gagal memuat daftar tiket perbaikan.';
			} else {
				tickets = ticketsJson.items ?? [];
			}

			if (assetsRes.ok) {
				const assetsJson = await assetsRes.json();
				assets = (assetsJson.items ?? []).filter((a: AssetOption) => a.status !== 'RETIRED');
			}
		} catch {
			errorMsg = 'Terjadi kesalahan jaringan saat memuat data perbaikan.';
		} finally {
			loading = false;
		}
	}

	const damagedAssets = $derived(assets.filter((a) => a.status === 'DAMAGED'));

	async function handleCreateTicket(e: SubmitEvent) {
		e.preventDefault();
		errorMsg = '';
		successMsg = '';
		creating = true;
		try {
			const res = await fetch('/api/v1/maintenance-tickets', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					assetId: newAssetId,
					kind: newKind,
					priority: Number(newPriority),
					problem: newProblem.trim(),
					expectedDoneAt: newExpectedDone ? new Date(newExpectedDone).toISOString() : null
				})
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal membuka tiket perbaikan.';
				return;
			}
			successMsg = `Tiket perbaikan untuk ${data.ticket.asset.code} berhasil dibuka.`;
			newProblem = '';
			newExpectedDone = '';
			showCreateForm = false;
			await loadData();
		} finally {
			creating = false;
		}
	}

	function openStartPanel(ticket: MaintenanceTicketRecord) {
		activeCompleteId = null;
		activeStartId = ticket.id;
		startHandler = 'INTERNAL';
		vendorId = '';
		claimType = '';
		rmaNumber = '';
		vendors = [];
		warranty = 'Memuat garansi…';
		Promise.all([
			masterOptions('vendors'),
			adminRequest('assets/' + ticket.assetId + '/profile?view=technical')
		])
			.then(([options, { profile }]) => {
				if (activeStartId !== ticket.id) return;
				vendors = options;
				const today = wibDate(new Date().toISOString());
				const end = profile.warrantyExpiresAt && wibDate(profile.warrantyExpiresAt);
				warranty = !end
					? 'Garansi belum tercatat'
					: end < today
						? 'Garansi berakhir ' + end
						: profile.warrantyStartsAt && wibDate(profile.warrantyStartsAt) > today
							? 'Garansi belum dimulai'
							: 'Garansi aktif hingga ' + end;
			})
			.catch(() => {
				if (activeStartId === ticket.id)
					warranty = 'Gagal memuat vendor dan garansi. Buka ulang panel.';
			});
		startSentAt = '';
		startAssignmentId = null;
		startCustodyHolderLabel = '';
		startServiceInEvidenceId = null;
		startServiceInLocationId = null;
		startServiceInNote = '';
		startClientOpId = crypto.randomUUID();
		startExpectedDone = ticket.expectedDoneAt
			? new Date(ticket.expectedDoneAt).toISOString().slice(0, 16)
			: '';

		if (ticket.asset.status === 'ASSIGNED') {
			fetch(
				`/api/v1/asset-assignments?assetId=${encodeURIComponent(ticket.assetId)}&openOnly=true&pageSize=1`
			)
				.then(async (r) => (r.ok ? r.json() : null))
				.then((json) => {
					if (activeStartId !== ticket.id || !json) return;
					const openAsg = (json.items ?? [])[0];
					if (openAsg) {
						startAssignmentId = openAsg.id;
						startCustodyHolderLabel = `${openAsg.employee?.name ?? 'Karyawan'}${openAsg.employee?.employeeCode ? ` (NIK ${openAsg.employee.employeeCode})` : ''}`;
					}
				})
				.catch(() => {});
		}
	}

	async function handleStartSubmit(e: SubmitEvent, ticket: MaintenanceTicketRecord) {
		e.preventDefault();
		errorMsg = '';
		successMsg = '';
		const ticketId = ticket.id;
		const isAssignedAsset = ticket.asset.status === 'ASSIGNED';
		if (isAssignedAsset && (!startAssignmentId || !startServiceInEvidenceId)) {
			errorMsg =
				'Barang berstatus Dialokasikan Tetap (ASSIGNED) wajib melampirkan foto bukti penerimaan servis (CUSTODY_SERVICE_IN).';
			return;
		}
		starting = true;
		try {
			const res = await fetch(`/api/v1/maintenance-tickets/${ticketId}/start`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					handler: startHandler,
					...(startHandler === 'VENDOR'
						? { vendorId, claimType, rmaNumber: rmaNumber.trim() || null }
						: {}),
					sentToVendorAt:
						startHandler === 'VENDOR' && startSentAt ? new Date(startSentAt).toISOString() : null,
					expectedDoneAt: startExpectedDone ? new Date(startExpectedDone).toISOString() : null,
					...(isAssignedAsset
						? {
								clientOpId: startClientOpId,
								assignmentId: startAssignmentId,
								serviceInEvidenceId: startServiceInEvidenceId,
								serviceInLocationId: startServiceInLocationId,
								serviceInCondition: 'NORMAL',
								serviceInNote: startServiceInNote.trim() || null
							}
						: {})
				})
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal memulai pengerjaan perbaikan.';
				if (res.status === 409) {
					startClientOpId = crypto.randomUUID();
				}
				return;
			}
			successMsg = `Pengerjaan perbaikan ${data.ticket.asset.code} dimulai; status barang kini Dalam Perbaikan.`;
			activeStartId = null;
			await loadData();
		} finally {
			starting = false;
		}
	}

	function openCompletePanel(ticket: MaintenanceTicketRecord) {
		activeStartId = null;
		activeCompleteId = ticket.id;
		completeOutcome = 'REPAIRED';
		completeCost = ticket.cost ?? undefined;
		completeResult = '';
		completeDecisionRef = '';
		completeClientOpId = crypto.randomUUID();
	}

	async function handleCompleteSubmit(e: SubmitEvent, ticket: MaintenanceTicketRecord) {
		e.preventDefault();
		errorMsg = '';
		successMsg = '';
		const ticketId = ticket.id;
		const isCustodyTicket = Boolean(ticket.assignmentId);
		if (isCustodyTicket && completeOutcome === 'RETIRED' && completeDecisionRef.trim().length < 3) {
			errorMsg =
				'Referensi keputusan afkir (decisionRef) wajib diisi minimal 3 karakter untuk menutup custody aset yang diafkir.';
			return;
		}
		completing = true;
		try {
			const res = await fetch(`/api/v1/maintenance-tickets/${ticketId}/complete`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					outcome: completeOutcome,
					cost: completeCost ?? null,
					result: completeResult.trim(),
					...(isCustodyTicket
						? {
								clientOpId: completeClientOpId,
								...(completeOutcome === 'RETIRED'
									? { decisionRef: completeDecisionRef.trim() }
									: {})
							}
						: {})
				})
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal menyelesaikan tiket perbaikan.';
				if (res.status === 409) {
					completeClientOpId = crypto.randomUUID();
				}
				return;
			}
			successMsg =
				isCustodyTicket && completeOutcome === 'REPAIRED'
					? `Tiket servis ${data.ticket.asset.code} selesai; barang kembali ke status Dialokasikan Tetap (Siap Serah Ulang ke Karyawan).`
					: `Tiket perbaikan ${data.ticket.asset.code} diselesaikan (${MaintenanceOutcomeLabels[completeOutcome]}).`;
			activeCompleteId = null;
			await loadData();
		} finally {
			completing = false;
		}
	}

	function formatCurrencyIdr(val: number | null): string {
		if (val === null || Number.isNaN(val)) return '-';
		return new Intl.NumberFormat('id-ID', {
			style: 'currency',
			currency: 'IDR',
			maximumFractionDigits: 0
		}).format(val);
	}

	onMount(() => {
		loadData();
	});
</script>

<div class="space-y-6">
	<div class="flex flex-wrap items-start justify-between gap-4">
		<div>
			<h1 class="text-2xl font-bold text-slate-900">Tiket Perbaikan & Perawatan Berkala</h1>
			<p class="mt-1 text-sm text-slate-600">
				Kelola tindak lanjut barang rusak, pengiriman ke vendor eksternal, biaya servis, dan jadwal
				perawatan berkala (Bagian 7.5 & BR-22).
			</p>
		</div>
		<button
			type="button"
			onclick={() => (showCreateForm = !showCreateForm)}
			class="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800"
		>
			{showCreateForm ? 'Tutup Form' : '+ Buka Tiket Perbaikan'}
		</button>
	</div>

	{#if errorMsg}
		<div class="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
			{errorMsg}
		</div>
	{/if}
	{#if successMsg}
		<div class="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-700">
			{successMsg}
		</div>
	{/if}

	{#if damagedAssets.length > 0}
		<div class="rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs text-amber-950">
			<div class="font-bold">
				Barang Berstatus Rusak Menunggu Tindak Lanjut ({damagedAssets.length}):
			</div>
			<div class="mt-2 flex flex-wrap gap-2">
				{#each damagedAssets as da (da.id)}
					<button
						type="button"
						onclick={() => {
							newAssetId = da.id;
							newKind = 'REPAIR';
							showCreateForm = true;
						}}
						class="rounded-lg border border-amber-400 bg-white px-2.5 py-1 font-semibold text-amber-950 hover:bg-amber-100"
					>
						+ {da.code} ({da.name})
					</button>
				{/each}
			</div>
		</div>
	{/if}

	{#if showCreateForm}
		<form
			onsubmit={handleCreateTicket}
			class="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
		>
			<h2 class="text-base font-bold text-slate-900">Buka Tiket Perbaikan / Servis Baru</h2>
			<div class="grid grid-cols-1 gap-4 md:grid-cols-3">
				<div>
					<label for="mt-asset" class="block text-xs font-semibold text-slate-700">
						Pilih Barang
					</label>
					<select
						id="mt-asset"
						required
						bind:value={newAssetId}
						class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
					>
						<option value="">-- Pilih Barang --</option>
						{#each assets as a (a.id)}
							<option value={a.id}>
								{a.code} — {a.name} ({AssetStatusLabels[a.status]})
							</option>
						{/each}
					</select>
				</div>

				<div>
					<label for="mt-kind" class="block text-xs font-semibold text-slate-700">
						Jenis Tiket
					</label>
					<select
						id="mt-kind"
						bind:value={newKind}
						class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
					>
						<option value="REPAIR">Perbaikan Kerusakan</option>
						<option value="PERIODIC">Perawatan Berkala</option>
					</select>
				</div>

				<div>
					<label for="mt-prio" class="block text-xs font-semibold text-slate-700">Prioritas</label>
					<select
						id="mt-prio"
						bind:value={newPriority}
						class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
					>
						<option value={1}>1 — Tinggi</option>
						<option value={2}>2 — Sedang</option>
						<option value={3}>3 — Rendah</option>
					</select>
				</div>
			</div>

			<div class="grid grid-cols-1 gap-4 md:grid-cols-3">
				<div class="md:col-span-2">
					<label for="mt-prob" class="block text-xs font-semibold text-slate-700">
						Deskripsi Kerusakan / Rincian Servis
					</label>
					<textarea
						id="mt-prob"
						rows="2"
						required
						minlength="3"
						bind:value={newProblem}
						placeholder="Jelaskan gejala kerusakan atau tindakan servis berkala..."
						class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
					></textarea>
				</div>
				<div>
					<label for="mt-exp" class="block text-xs font-semibold text-slate-700">
						Perkiraan Selesai (Opsional)
					</label>
					<input
						id="mt-exp"
						type="datetime-local"
						bind:value={newExpectedDone}
						class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
					/>
				</div>
			</div>

			<div class="flex justify-end gap-2">
				<button
					type="button"
					onclick={() => (showCreateForm = false)}
					class="rounded-lg border border-slate-300 px-4 py-2 text-xs font-semibold text-slate-700"
				>
					Batal
				</button>
				<button
					type="submit"
					disabled={creating}
					class="rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white disabled:opacity-50"
				>
					{creating ? 'Menyimpan...' : 'Simpan Tiket'}
				</button>
			</div>
		</form>
	{/if}

	<form
		onsubmit={(e) => {
			e.preventDefault();
			loadData();
		}}
		class="flex flex-wrap items-end gap-4 rounded-xl border border-slate-200 bg-white p-4 shadow-xs"
	>
		<div>
			<label for="flt-st" class="block text-xs font-medium text-slate-600">Status Tiket</label>
			<select
				id="flt-st"
				bind:value={filterStatus}
				class="mt-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
			>
				<option value="">Semua Status</option>
				{#each Object.entries(MaintenanceStatusLabels) as [k, label] (k)}
					<option value={k}>{label}</option>
				{/each}
			</select>
		</div>
		<div>
			<label for="flt-kd" class="block text-xs font-medium text-slate-600">Jenis</label>
			<select
				id="flt-kd"
				bind:value={filterKind}
				class="mt-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
			>
				<option value="">Semua Jenis</option>
				{#each Object.entries(MaintenanceKindLabels) as [k, label] (k)}
					<option value={k}>{label}</option>
				{/each}
			</select>
		</div>
		<div class="min-w-52 flex-1">
			<label for="flt-q" class="block text-xs font-medium text-slate-600">
				Cari Kode / Nama Barang / Vendor
			</label>
			<input
				id="flt-q"
				type="text"
				bind:value={filterSearch}
				placeholder="Mis. AST-0001 atau nama vendor..."
				class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
			/>
		</div>
		<button
			type="submit"
			class="rounded-lg bg-slate-900 px-4 py-1.5 text-sm font-medium text-white hover:bg-slate-800"
		>
			Terapkan Filter
		</button>
	</form>

	<div class="space-y-4">
		{#if loading}
			<p class="text-sm text-slate-500">Memuat daftar tiket perbaikan...</p>
		{:else if tickets.length === 0}
			<div
				class="rounded-xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-500"
			>
				Belum ada tiket perbaikan atau perawatan berkala yang sesuai filter.
			</div>
		{:else}
			{#each tickets as t (t.id)}
				<div class="space-y-3 rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
					<div class="flex flex-wrap items-start justify-between gap-3">
						<div>
							<div class="flex flex-wrap items-center gap-2">
								<span class="font-mono text-sm font-bold text-slate-900">
									{t.asset.code} — {t.asset.name}
								</span>
								<span
									class="rounded-full px-2.5 py-0.5 text-xs font-bold {t.status === 'DONE'
										? 'bg-emerald-100 text-emerald-800'
										: t.status === 'IN_PROGRESS'
											? 'bg-blue-100 text-blue-800'
											: 'bg-amber-100 text-amber-900'}"
								>
									{MaintenanceStatusLabels[t.status]}
								</span>
								<span
									class="rounded-md bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700"
								>
									{MaintenanceKindLabels[t.kind]} · Prioritas {MaintenancePriorityLabels[
										t.priority
									] ?? t.priority}
								</span>
								<span class="rounded-md border border-slate-200 px-2 py-0.5 text-xs text-slate-600">
									Status Barang: <strong>{AssetStatusLabels[t.asset.status]}</strong>
								</span>
								<DeviceSeats seats={t.activeLicenseSeats} />
								{#if t.custodySummary}
									<a
										href={`/admin/custody/${t.custodySummary.id}`}
										class="rounded-md bg-teal-100 px-2 py-0.5 text-xs font-semibold text-teal-900 hover:bg-teal-200"
									>
										Custody: {t.custodySummary.employee?.name ?? 'Karyawan'} ({CustodyStateLabels[
											t.custodySummary.state
										]})
									</a>
								{/if}
							</div>
							<div class="mt-1 text-xs text-slate-500">
								Dibuka oleh <strong>{t.openedBy.name}</strong> pada
								{new Date(t.openedAt).toLocaleString('id-ID')}
								{#if t.asset.homeLocation}
									· Lokasi asal: {t.asset.homeLocation.name}
								{/if}
							</div>
						</div>

						{#if t.status === 'OPEN'}
							<button
								type="button"
								onclick={() => openStartPanel(t)}
								class="rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
							>
								Mulai Pengerjaan
							</button>
						{:else if t.status === 'IN_PROGRESS'}
							<button
								type="button"
								onclick={() => openCompletePanel(t)}
								class="rounded-lg bg-emerald-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-800"
							>
								Selesaikan Perbaikan
							</button>
						{/if}
					</div>

					<div class="rounded-lg bg-slate-50 p-3 text-xs text-slate-800 space-y-1">
						<div><strong>Keluhan / Rincian:</strong> {t.problem}</div>
						{#if t.handler}
							<div>
								<strong>Pelaksana:</strong>
								{MaintenanceHandlerLabels[t.handler]}
								{t.vendorName ? ` (${t.vendorName})` : ''}
								{#if t.sentToVendorAt}
									· Dikirim ke vendor: {new Date(t.sentToVendorAt).toLocaleString('id-ID')}
								{/if}
							</div>
						{/if}
						{#if t.expectedDoneAt}
							<div>
								<strong>Perkiraan Selesai:</strong>
								{new Date(t.expectedDoneAt).toLocaleString('id-ID')}
							</div>
						{/if}
						{#if t.status === 'DONE'}
							<div class="border-t border-slate-200 pt-1.5 text-emerald-900">
								<strong>Hasil Akhir:</strong>
								{t.outcome ? MaintenanceOutcomeLabels[t.outcome] : '-'} · Biaya:
								<strong>{formatCurrencyIdr(t.cost)}</strong>
								{#if t.completedAt}
									· Selesai: {new Date(t.completedAt).toLocaleString('id-ID')}
								{/if}
								{#if t.result}
									<div class="mt-0.5 text-slate-700">Catatan uji/tindakan: {t.result}</div>
								{/if}
							</div>
						{/if}
						{#if t.sourceLoanItem}
							<div class="flex flex-wrap items-center gap-3 pt-1">
								{#if t.sourceLoanItem.damageNote}
									<span class="text-red-700">
										Catatan pengembalian rusak: {t.sourceLoanItem.damageNote}
									</span>
								{/if}
								{#if t.sourceLoanItem.damageSignedUrl}
									<a
										href={t.sourceLoanItem.damageSignedUrl}
										target="_blank"
										rel="noreferrer"
										class="font-semibold text-blue-700 underline"
									>
										Lihat Foto Detail Kerusakan
									</a>
								{/if}
								{#if t.sourceLoanItem.returnSignedUrl}
									<a
										href={t.sourceLoanItem.returnSignedUrl}
										target="_blank"
										rel="noreferrer"
										class="font-semibold text-blue-700 underline"
									>
										Lihat Foto Pengembalian
									</a>
								{/if}
							</div>
						{/if}
					</div>

					<a
						class="inline-flex rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-sm font-semibold text-blue-800"
						href={'/admin/consumables?maintenanceTicketId=' + t.id + '&assetId=' + t.assetId}
						>Jurnal sparepart</a
					>
					{#if t.vendorId}<RmaPanel
							id={t.id}
							asset={t.asset}
							onchange={(cost) => {
								t.cost = cost;
								if (activeCompleteId === t.id) completeCost = cost ?? undefined;
							}}
						/>{/if}
					{#if activeStartId === t.id}
						<form
							onsubmit={(ev) => handleStartSubmit(ev, t)}
							class="space-y-3 rounded-xl border border-slate-300 bg-slate-50 p-4"
						>
							<div class="text-sm font-bold text-slate-900">
								Mulai Pengerjaan Perbaikan ({t.asset.code})
							</div>
							{#if t.asset.status === 'BORROWED' || t.asset.status === 'PENDING_APPROVAL'}
								<div
									class="rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-950"
								>
									<strong>Perhatian (BR-22):</strong> Barang ini masih berstatus
									<strong>{AssetStatusLabels[t.asset.status]}</strong>. Pengerjaan perbaikan baru
									dapat dimulai setelah barang dikembalikan.
								</div>
							{:else if t.asset.status === 'ASSIGNED'}
								<div
									class="space-y-2.5 rounded-lg border border-teal-300 bg-teal-50 p-3 text-xs text-teal-950"
								>
									<div>
										<strong>Servis Sementara Aset Custody:</strong> Barang ini sedang dialokasikan
										tetap kepada <strong>{startCustodyHolderLabel || 'karyawan'}</strong>. Custody
										tetap aktif (`IN_SERVICE`) dan wajib melampirkan foto kamera penerimaan oleh IT.
									</div>
									<CustodyCamera
										purpose="CUSTODY_SERVICE_IN"
										actionLabel="TERIMA SERVIS CUSTODY"
										buttonLabel="Buka Kamera Bukti Terima Servis (Wajib)"
										asset={{ code: t.asset.code, name: t.asset.name }}
										capturedEvidenceId={startServiceInEvidenceId}
										oncaptured={({ evidenceId, locationId }) => {
											startServiceInEvidenceId = evidenceId;
											startServiceInLocationId = locationId;
										}}
									/>
									<input
										type="text"
										maxlength="1000"
										bind:value={startServiceInNote}
										placeholder="Catatan kondisi penerimaan servis (opsional)..."
										class="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900"
									/>
								</div>
							{/if}
							<div class="grid grid-cols-1 gap-3 md:grid-cols-3">
								<div>
									<label for={`sh-${t.id}`} class="block text-xs font-semibold text-slate-700">
										Pelaksana Perbaikan
									</label>
									<select
										id={`sh-${t.id}`}
										bind:value={startHandler}
										class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
									>
										<option value="INTERNAL">Teknisi Internal</option>
										<option value="VENDOR">Vendor Eksternal</option>
									</select>
								</div>
								{#if startHandler === 'VENDOR'}
									<label class="text-xs font-semibold"
										>Vendor aktif<select required class={field} bind:value={vendorId}
											><option value="">Pilih vendor</option>{#each vendors as v (v.id)}<option
													value={v.id}>{v.name} · {v.code}</option
												>{/each}</select
										></label
									>
									<label class="text-xs font-semibold"
										>Jenis klaim<select required class={field} bind:value={claimType}
											><option value="">Pilih klaim</option><option value="WARRANTY">Garansi</option
											><option value="PAID">Berbayar</option></select
										><span class="mt-1 inline-block rounded bg-sky-100 px-2 py-1 text-sky-900"
											>{warranty}</span
										></label
									>
									<label class="text-xs font-semibold"
										>Nomor RMA (boleh menyusul)<input
											class={field}
											maxlength="160"
											bind:value={rmaNumber}
										/></label
									>
									<div>
										<label for={`ss-${t.id}`} class="block text-xs font-semibold text-slate-700">
											Waktu Kirim ke Vendor
										</label>
										<input
											id={`ss-${t.id}`}
											type="datetime-local"
											bind:value={startSentAt}
											class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
										/>
									</div>
								{/if}
								<div>
									<label for={`se-${t.id}`} class="block text-xs font-semibold text-slate-700">
										Perkiraan Selesai
									</label>
									<input
										id={`se-${t.id}`}
										type="datetime-local"
										bind:value={startExpectedDone}
										class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
									/>
								</div>
							</div>
							<div class="flex justify-end gap-2">
								<button
									type="button"
									onclick={() => (activeStartId = null)}
									class="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700"
								>
									Batal
								</button>
								<button
									type="submit"
									disabled={starting}
									class="rounded-lg bg-slate-900 px-4 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
								>
									{starting ? 'Memproses...' : 'Konfirmasi Mulai Perbaikan'}
								</button>
							</div>
						</form>
					{/if}

					{#if activeCompleteId === t.id}
						<form
							onsubmit={(ev) => handleCompleteSubmit(ev, t)}
							class="space-y-3 rounded-xl border border-emerald-300 bg-emerald-50/60 p-4"
						>
							<div class="text-sm font-bold text-slate-900">
								Selesaikan Perbaikan & Uji Fungsi ({t.asset.code})
							</div>
							<div class="grid grid-cols-1 gap-3 md:grid-cols-2">
								<div>
									<label for={`co-${t.id}`} class="block text-xs font-semibold text-slate-700">
										Keputusan Akhir Status Barang
									</label>
									<select
										id={`co-${t.id}`}
										bind:value={completeOutcome}
										class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
									>
										<option value="REPAIRED">
											{t.assignmentId
												? 'Selesai Diperbaiki → Kembali ke Custody (Siap Serah Ulang)'
												: 'Selesai Diperbaiki → Kembali Tersedia'}
										</option>
										<option value="RETIRED">Tidak Layak Pakai → Afkir (RETIRED)</option>
									</select>
								</div>
								<div>
									<label for={`cc-${t.id}`} class="block text-xs font-semibold text-slate-700">
										Biaya perbaikan (Rp, {t.vendorId ? 'wajib termasuk nol' : 'opsional'})
									</label>
									<input
										id={`cc-${t.id}`}
										type="number"
										min="0"
										step="0.01"
										required={!!t.vendorId}
										bind:value={completeCost}
										placeholder="Mis. 350000"
										class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
									/>
								</div>
							</div>
							<div>
								<label for={`cr-${t.id}`} class="block text-xs font-semibold text-slate-700">
									Catatan Tindakan & Hasil Uji Fungsi (Wajib)
								</label>
								<textarea
									id={`cr-${t.id}`}
									rows="2"
									required
									minlength="3"
									bind:value={completeResult}
									placeholder="Jelaskan komponen yang diganti atau alasan afkir..."
									class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
								></textarea>
							</div>
							{#if t.assignmentId && completeOutcome === 'RETIRED'}
								<div>
									<label for={`cdr-${t.id}`} class="block text-xs font-semibold text-red-900">
										Nomor Referensi Keputusan Afkir Custody (Wajib — Menutup Alokasi Tetap Tanpa
										BAST-K)
									</label>
									<input
										id={`cdr-${t.id}`}
										type="text"
										required
										minlength="3"
										maxlength="160"
										bind:value={completeDecisionRef}
										placeholder="Mis. SK-AFKIR-IT-2026-012"
										class="mt-1 w-full rounded-lg border border-red-300 bg-white px-3 py-2 text-sm"
									/>
								</div>
							{/if}
							<div class="flex justify-end gap-2">
								<button
									type="button"
									onclick={() => (activeCompleteId = null)}
									class="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700"
								>
									Batal
								</button>
								<button
									type="submit"
									disabled={completing}
									class="rounded-lg bg-emerald-700 px-4 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
								>
									{completing ? 'Menyimpan...' : 'Simpan Penyelesaian'}
								</button>
							</div>
						</form>
					{/if}
				</div>
			{/each}
		{/if}
	</div>
</div>
