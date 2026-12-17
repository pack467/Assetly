<script lang="ts">
	import DeviceSeats from '$lib/components/DeviceSeats.svelte';
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import CustodyCamera from '$lib/components/CustodyCamera.svelte';
	import {
		AssetStatusLabels,
		CustodyEndLabels,
		CustodyEventKindLabels,
		CustodyStateLabels,
		type AssetStatusKey
	} from '$lib/shared/enums';

	interface AccessorySnapshotRow {
		name: string;
		requiredQty: number;
		deliveredQty: number;
		returnedQty: number | null;
		condition: 'NORMAL' | 'DAMAGED';
	}

	interface CustodyEventRecord {
		id: string;
		kind: keyof typeof CustodyEventKindLabels;
		occurredAt: string;
		condition: 'NORMAL' | 'DAMAGED' | null;
		note: string | null;
		decisionRef: string | null;
		ticketId: string | null;
		accessories: AccessorySnapshotRow[];
		evidenceSignedUrl: string | null;
		damageSignedUrl: string | null;
		actor?: { id: string; name: string; email: string };
		location?: { id: string; name: string } | null;
		document: { id: string; documentNo: string; issuedAt: string } | null;
	}

	interface LinkedMaintTicket {
		id: string;
		kind: string;
		status: string;
		handler: string | null;
		vendorName: string | null;
		problem: string;
		outcome: string | null;
		openedAt: string;
		completedAt: string | null;
	}

	interface CustodyAssignmentDetail {
		activeLicenseSeats?: { code: string; id: string; name: string }[];
		id: string;
		state: keyof typeof CustodyStateLabels;
		assignedAt: string;
		endedAt: string | null;
		endReason: keyof typeof CustodyEndLabels | null;
		version: number;
		asset: {
			id: string;
			code: string;
			name: string;
			serialNumber: string | null;
			status: AssetStatusKey;
			version: number;
			category?: { id: string; name: string };
			homeLocation?: { id: string; name: string } | null;
		};
		employee: {
			id: string;
			name: string;
			email: string;
			isActive: boolean;
			employeeCode: string | null;
			jobTitle: string | null;
			department?: { id: string; code: string; name: string } | null;
		};
		assignedBy?: { id: string; name: string };
		endedBy?: { id: string; name: string } | null;
		events: CustodyEventRecord[];
		maintenanceTickets: LinkedMaintTicket[];
		issueDocument: { id: string; documentNo: string; issuedAt: string } | null;
		returnDocument: { id: string; documentNo: string; issuedAt: string } | null;
	}

	let assignment = $state<CustodyAssignmentDetail | null>(null);
	let loading = $state(true);
	let errorMsg = $state('');
	let successMsg = $state('');
	let activeAction = $state<'none' | 'return' | 'service_out' | 'lost'>('none');
	let submitting = $state(false);

	// State form Penarikan (RETURN -> BAST-K)
	let returnCondition = $state<'NORMAL' | 'DAMAGED'>('NORMAL');
	let returnEvidenceId = $state<string | null>(null);
	let returnLocationId = $state<string | null>(null);
	let returnDamageEvidenceId = $state<string | null>(null);
	let returnNote = $state('');
	let missingAccessoryDecisionRef = $state('');
	let returnAccessories = $state<
		Array<{
			name: string;
			deliveredQty: number;
			returnedQty: number;
			condition: 'NORMAL' | 'DAMAGED';
		}>
	>([]);
	let returnClientOpId = $state<string>(crypto.randomUUID());

	// State form Serah Ulang Pascaservis (SERVICE_OUT)
	let serviceOutTicketId = $state('');
	let serviceOutEvidenceId = $state<string | null>(null);
	let serviceOutLocationId = $state<string | null>(null);
	let serviceOutNote = $state('');
	let serviceOutClientOpId = $state<string>(crypto.randomUUID());

	// State form Kehilangan (LOST)
	let lostDecisionRef = $state('');
	let lostNote = $state('');
	let lostClientOpId = $state<string>(crypto.randomUUID());

	const hasAccessoryShortage = $derived(
		returnAccessories.some((a) => a.returnedQty < a.deliveredQty)
	);

	const completedRepairedTickets = $derived.by(() => {
		if (!assignment) return [];
		const handedOffTicketIds = new Set(
			assignment.events
				.filter((e) => e.kind === 'SERVICE_OUT' && e.ticketId)
				.map((e) => e.ticketId!)
		);
		return assignment.maintenanceTickets.filter(
			(t) => t.status === 'DONE' && t.outcome === 'REPAIRED' && !handedOffTicketIds.has(t.id)
		);
	});

	async function loadDetail() {
		loading = true;
		errorMsg = '';
		try {
			const res = await fetch(
				`/api/v1/asset-assignments/${encodeURIComponent(page.params.id ?? '')}`
			);
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal memuat detail alokasi custody.';
				return;
			}
			assignment = data.assignment;
			const issueEv = data.assignment?.events?.find((e: CustodyEventRecord) => e.kind === 'ISSUE');
			returnAccessories = (issueEv?.accessories ?? []).map((acc: AccessorySnapshotRow) => ({
				name: acc.name,
				deliveredQty: acc.deliveredQty,
				returnedQty: acc.deliveredQty,
				condition: 'NORMAL' as const
			}));
			if (completedRepairedTickets.length > 0) {
				serviceOutTicketId = completedRepairedTickets[0].id;
			}
		} catch {
			errorMsg = 'Terjadi kesalahan jaringan saat memuat detail custody.';
		} finally {
			loading = false;
		}
	}

	async function handleReturnSubmit(e: SubmitEvent) {
		e.preventDefault();
		if (!assignment || !returnEvidenceId) return;
		submitting = true;
		errorMsg = '';
		successMsg = '';
		try {
			const res = await fetch(`/api/v1/asset-assignments/${assignment.id}/return`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					clientOpId: returnClientOpId,
					assignmentVersion: assignment.version,
					assetVersion: assignment.asset.version,
					locationId: returnLocationId,
					condition: returnCondition,
					evidenceId: returnEvidenceId,
					damageEvidenceId: returnCondition === 'DAMAGED' ? returnDamageEvidenceId : null,
					accessories: returnAccessories.map((a) => ({
						name: a.name,
						returnedQty: a.returnedQty,
						condition: a.condition
					})),
					missingAccessoryDecisionRef: hasAccessoryShortage
						? missingAccessoryDecisionRef.trim() || null
						: null,
					note: returnNote.trim() || null
				})
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal memproses penarikan aset custody.';
				if (res.status === 409) {
					returnClientOpId = crypto.randomUUID();
					await loadDetail();
				}
				return;
			}
			assignment = data.assignment;
			activeAction = 'none';
			returnClientOpId = crypto.randomUUID();
			successMsg = `Penarikan fisik selesai dan dokumen ${data.assignment.returnDocument?.documentNo ?? 'BAST-K'} telah diterbitkan.`;
		} catch {
			errorMsg =
				'Koneksi terputus sebelum konfirmasi server diterima. Anda dapat mengirim ulang tanpa membuat BAST-K ganda.';
		} finally {
			submitting = false;
		}
	}

	async function handleServiceOutSubmit(e: SubmitEvent) {
		e.preventDefault();
		if (!assignment || !serviceOutEvidenceId || !serviceOutTicketId) return;
		submitting = true;
		errorMsg = '';
		successMsg = '';
		try {
			const res = await fetch(`/api/v1/asset-assignments/${assignment.id}/service-out`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					clientOpId: serviceOutClientOpId,
					assignmentVersion: assignment.version,
					ticketId: serviceOutTicketId,
					locationId: serviceOutLocationId,
					condition: 'NORMAL',
					evidenceId: serviceOutEvidenceId,
					note: serviceOutNote.trim() || null
				})
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal mencatat penyerahan ulang pascaservis.';
				if (res.status === 409) {
					serviceOutClientOpId = crypto.randomUUID();
					await loadDetail();
				}
				return;
			}
			assignment = data.assignment;
			activeAction = 'none';
			serviceOutClientOpId = crypto.randomUUID();
			successMsg = 'Aset berhasil diserahkan kembali ke karyawan pemegang pascaservis.';
		} catch {
			errorMsg = 'Koneksi terputus saat menyimpan penyerahan ulang. Silakan coba lagi.';
		} finally {
			submitting = false;
		}
	}

	async function handleLostSubmit(e: SubmitEvent) {
		e.preventDefault();
		if (!assignment) return;
		submitting = true;
		errorMsg = '';
		successMsg = '';
		try {
			const res = await fetch(`/api/v1/asset-assignments/${assignment.id}/lost`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					clientOpId: lostClientOpId,
					assignmentVersion: assignment.version,
					assetVersion: assignment.asset.version,
					decisionRef: lostDecisionRef.trim(),
					note: lostNote.trim()
				})
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal menutup alokasi karena kehilangan.';
				if (res.status === 409) {
					lostClientOpId = crypto.randomUUID();
					await loadDetail();
				}
				return;
			}
			assignment = data.assignment;
			activeAction = 'none';
			lostClientOpId = crypto.randomUUID();
			successMsg =
				'Kasus kehilangan tercatat; alokasi ditutup dan aset ditetapkan Hilang (LOST) tanpa menerbitkan BAST pengembalian.';
		} catch {
			errorMsg = 'Koneksi terputus saat menyimpan keputusan kehilangan. Silakan coba lagi.';
		} finally {
			submitting = false;
		}
	}

	onMount(() => {
		loadDetail();
	});
</script>

<div class="space-y-6">
	<div>
		<a
			href="/admin/custody"
			class="text-xs font-semibold text-slate-600 underline hover:text-slate-900"
		>
			← Kembali ke Daftar Custody &amp; BAST
		</a>
		<h1 class="mt-1 text-2xl font-bold text-slate-900">
			Detail Alokasi Tetap (Custody) &amp; Dokumen BAST
		</h1>
	</div>

	{#if errorMsg}
		<div class="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
			{errorMsg}
		</div>
	{/if}
	{#if successMsg}
		<div class="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900">
			{successMsg}
		</div>
	{/if}

	{#if loading}
		<div class="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-500">
			Memuat detail alokasi custody...
		</div>
	{:else if assignment}
		<div class="rounded-xl border border-slate-200 bg-white p-5 shadow-xs space-y-4">
			<div class="flex flex-wrap items-start justify-between gap-4">
				<div>
					<div class="flex flex-wrap items-center gap-2">
						<span class="font-mono text-lg font-extrabold text-slate-900">
							{assignment.asset.code}
						</span>
						<span class="text-lg font-bold text-slate-900">{assignment.asset.name}</span>
						<span
							class="rounded-full px-3 py-0.5 text-xs font-bold {assignment.state === 'CLOSED'
								? 'bg-slate-100 text-slate-700'
								: assignment.state === 'IN_SERVICE'
									? 'bg-amber-100 text-amber-900'
									: assignment.state === 'READY_FOR_HANDOFF'
										? 'bg-blue-100 text-blue-900'
										: 'bg-teal-100 text-teal-900'}"
						>
							{CustodyStateLabels[assignment.state]}
						</span>
					</div>
					<div class="mt-1 text-xs text-slate-600">
						SN: <span class="font-mono">{assignment.asset.serialNumber ?? '-'}</span> · Kategori:
						{assignment.asset.category?.name ?? '-'} · Status Barang:
						<strong>{AssetStatusLabels[assignment.asset.status]}</strong>
					</div>
				</div>

				<div class="flex flex-wrap items-center gap-2">
					{#if assignment.issueDocument}
						<a
							href={`/api/v1/custody-documents/${assignment.issueDocument.id}/pdf`}
							target="_blank"
							rel="noreferrer"
							class="rounded-lg bg-teal-800 px-3.5 py-2 text-xs font-semibold text-white hover:bg-teal-900"
						>
							Cetak / Unduh {assignment.issueDocument.documentNo} (PDF)
						</a>
					{/if}
					{#if assignment.returnDocument}
						<a
							href={`/api/v1/custody-documents/${assignment.returnDocument.id}/pdf`}
							target="_blank"
							rel="noreferrer"
							class="rounded-lg bg-blue-800 px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-900"
						>
							Cetak / Unduh {assignment.returnDocument.documentNo} (PDF)
						</a>
					{/if}
				</div>
			</div>

			<div
				class="grid grid-cols-1 gap-4 rounded-xl bg-slate-50 p-4 text-xs text-slate-700 md:grid-cols-2"
			>
				<div>
					<div class="font-bold uppercase text-slate-500">Karyawan Pemegang</div>
					<div class="mt-1 text-sm font-bold text-slate-900">
						<a href={`/admin/employees/${assignment.employee.id}`} class="underline">
							{assignment.employee.name}
						</a>
					</div>
					<div>NIK: <span class="font-mono">{assignment.employee.employeeCode ?? '-'}</span></div>
					<div>
						Departemen: {assignment.employee.department?.name ?? '-'} ({assignment.employee
							.department?.code ?? '-'})
					</div>
					<div>Jabatan: {assignment.employee.jobTitle ?? '-'}</div>
				</div>
				<div>
					<div class="font-bold uppercase text-slate-500">Jejak Waktu Custody</div>
					<div class="mt-1">
						Diserahkan: <strong>{new Date(assignment.assignedAt).toLocaleString('id-ID')}</strong>
						oleh {assignment.assignedBy?.name ?? '-'}
					</div>
					{#if assignment.endedAt}
						<div>
							Ditutup: <strong>{new Date(assignment.endedAt).toLocaleString('id-ID')}</strong>
							({assignment.endReason ? CustodyEndLabels[assignment.endReason] : '-'}) oleh
							{assignment.endedBy?.name ?? '-'}
						</div>
					{:else}
						<div class="mt-1 text-teal-800 font-semibold">
							Masih aktif — memblokir peminjaman sementara &amp; penonaktifan user (BR-16).
						</div>
					{/if}
				</div>
			</div>

			<DeviceSeats seats={assignment.activeLicenseSeats} />
			{#if assignment.state === 'WITH_EMPLOYEE' || assignment.state === 'READY_FOR_HANDOFF'}
				<div class="flex flex-wrap gap-2 border-t border-slate-200 pt-4">
					{#if assignment.state === 'READY_FOR_HANDOFF'}
						<button
							type="button"
							onclick={() =>
								(activeAction = activeAction === 'service_out' ? 'none' : 'service_out')}
							class="rounded-lg bg-blue-700 px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-800"
						>
							Serahkan Ulang Pascaservis (SERVICE_OUT)
						</button>
					{/if}
					<button
						type="button"
						onclick={() => (activeAction = activeAction === 'return' ? 'none' : 'return')}
						class="rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800"
					>
						Tarik / Kembalikan Fisik Aset (Terbit BAST-K)
					</button>
					<a
						href="/admin/maintenance"
						class="rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100"
					>
						Proses Servis Sementara (Menu Perbaikan) →
					</a>
					<button
						type="button"
						onclick={() => (activeAction = activeAction === 'lost' ? 'none' : 'lost')}
						class="rounded-lg border border-red-300 bg-red-50 px-3.5 py-2 text-xs font-semibold text-red-800 hover:bg-red-100"
					>
						Tutup karena Kehilangan (LOST)
					</button>
				</div>
			{:else if assignment.state === 'IN_SERVICE'}
				<div class="rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950">
					Aset ini sedang berada di Tim IT / Vendor untuk perbaikan sementara (`IN_SERVICE`).
					Selesaikan tiket perbaikan terlebih dahulu melalui
					<a href="/admin/maintenance" class="font-bold underline">Menu Perbaikan</a>.
				</div>
			{/if}
		</div>

		<!-- FORM SERAH ULANG PASCASERVIS -->
		{#if activeAction === 'service_out'}
			<form
				onsubmit={handleServiceOutSubmit}
				class="space-y-4 rounded-xl border border-blue-300 bg-blue-50/40 p-5"
			>
				<h2 class="text-base font-bold text-slate-900">
					Penyerahan Ulang ke Karyawan Pascaservis (`SERVICE_OUT`)
				</h2>
				<div>
					<label for="so-ticket" class="block text-xs font-semibold text-slate-700">
						Tiket Perbaikan yang Telah Selesai (`REPAIRED`)
					</label>
					<select
						id="so-ticket"
						required
						bind:value={serviceOutTicketId}
						class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
					>
						{#each completedRepairedTickets as t (t.id)}
							<option value={t.id}>
								{t.problem} (Selesai: {t.completedAt
									? new Date(t.completedAt).toLocaleString('id-ID')
									: '-'})
							</option>
						{/each}
					</select>
				</div>

				<CustodyCamera
					purpose="CUSTODY_SERVICE_OUT"
					actionLabel="SERAH ULANG SERVIS"
					buttonLabel="Buka Kamera Bukti Serah Ulang"
					asset={{ code: assignment.asset.code, name: assignment.asset.name }}
					capturedEvidenceId={serviceOutEvidenceId}
					oncaptured={({ evidenceId, locationId }) => {
						serviceOutEvidenceId = evidenceId;
						serviceOutLocationId = locationId;
					}}
				/>

				<div>
					<label for="so-note" class="block text-xs font-semibold text-slate-700">
						Catatan Penyerahan Ulang (Opsional)
					</label>
					<input
						id="so-note"
						type="text"
						maxlength="1000"
						bind:value={serviceOutNote}
						placeholder="Mis. Diserahkan kembali setelah penggantian baterai lulus uji"
						class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
					/>
				</div>

				<div class="flex justify-end gap-2">
					<button
						type="button"
						onclick={() => (activeAction = 'none')}
						class="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700"
					>
						Batal
					</button>
					<button
						type="submit"
						disabled={submitting || !serviceOutEvidenceId || !serviceOutTicketId}
						class="rounded-lg bg-blue-700 px-4 py-2 text-xs font-semibold text-white disabled:opacity-50"
					>
						{submitting ? 'Menyimpan...' : 'Konfirmasi Penyerahan Ulang'}
					</button>
				</div>
			</form>
		{/if}

		<!-- FORM PENARIKAN FISIK (RETURN -> BAST-K) -->
		{#if activeAction === 'return'}
			<form
				onsubmit={handleReturnSubmit}
				class="space-y-4 rounded-xl border border-slate-300 bg-white p-5 shadow-xs"
			>
				<h2 class="text-base font-bold text-slate-900">
					Penarikan / Pengembalian Fisik Aset (Terbit BAST-K)
				</h2>

				<div class="grid grid-cols-1 gap-4 md:grid-cols-2">
					<div>
						<label for="ret-cond" class="block text-xs font-semibold text-slate-700">
							Kondisi Fisik Saat Ditarik
						</label>
						<select
							id="ret-cond"
							bind:value={returnCondition}
							class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
						>
							<option value="NORMAL">Normal / Baik (Aset kembali Tersedia)</option>
							<option value="DAMAGED">
								Rusak (Aset menjadi Rusak &amp; otomatis buka Tiket Perbaikan)
							</option>
						</select>
					</div>
					<div>
						<label for="ret-note" class="block text-xs font-semibold text-slate-700">
							Catatan Pengembalian {returnCondition === 'DAMAGED' || hasAccessoryShortage
								? '(Wajib)'
								: '(Opsional)'}
						</label>
						<input
							id="ret-note"
							type="text"
							required={returnCondition === 'DAMAGED' || hasAccessoryShortage}
							maxlength="1000"
							bind:value={returnNote}
							placeholder={returnCondition === 'DAMAGED'
								? 'Jelaskan kerusakan fisik perangkat...'
								: 'Catatan serah kembali...'}
							class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
						/>
					</div>
				</div>

				{#if returnAccessories.length > 0}
					<div class="rounded-lg border border-slate-200 bg-slate-50 p-3 space-y-2">
						<div class="text-xs font-semibold text-slate-800">
							Verifikasi Kelengkapan terhadap Snapshot Serah Awal
						</div>
						{#each returnAccessories as acc, idx (acc.name)}
							<div
								class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs"
							>
								<span class="font-medium text-slate-900">
									{acc.name}
									<span class="text-slate-500">(Diserahkan awal: {acc.deliveredQty})</span>
								</span>
								<div class="flex items-center gap-3">
									<label class="flex items-center gap-1">
										<span>Kembali:</span>
										<input
											type="number"
											min="0"
											max={acc.deliveredQty}
											bind:value={returnAccessories[idx].returnedQty}
											class="w-16 rounded border border-slate-300 px-2 py-1 text-center font-semibold"
										/>
									</label>
									<select
										bind:value={returnAccessories[idx].condition}
										class="rounded border border-slate-300 bg-white px-2 py-1"
									>
										<option value="NORMAL">Baik</option>
										<option value="DAMAGED">Rusak</option>
									</select>
								</div>
							</div>
						{/each}

						{#if hasAccessoryShortage}
							<div
								class="rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950"
							>
								<label for="ret-shortage-ref" class="block font-bold">
									Terdapat Selisih Kurang Kelengkapan — Referensi Keputusan Admin Wajib Diisi:
								</label>
								<input
									id="ret-shortage-ref"
									type="text"
									required
									minlength="3"
									maxlength="160"
									bind:value={missingAccessoryDecisionRef}
									placeholder="Mis. BA-KEHILANGAN-ADAPTOR-2026-09"
									class="mt-1.5 w-full rounded-lg border border-amber-400 bg-white px-3 py-1.5 text-sm"
								/>
							</div>
						{/if}
					</div>
				{/if}

				<CustodyCamera
					purpose="CUSTODY_RETURN"
					actionLabel="KEMBALI CUSTODY (BAST-K)"
					buttonLabel="Buka Kamera Bukti Pengembalian"
					asset={{ code: assignment.asset.code, name: assignment.asset.name }}
					capturedEvidenceId={returnEvidenceId}
					oncaptured={({ evidenceId, locationId }) => {
						returnEvidenceId = evidenceId;
						returnLocationId = locationId;
					}}
				/>

				{#if returnCondition === 'DAMAGED'}
					<CustodyCamera
						purpose="CUSTODY_DAMAGE"
						actionLabel="DETAIL RUSAK CUSTODY"
						buttonLabel="Buka Kamera Foto Detail Kerusakan (Wajib)"
						asset={{ code: assignment.asset.code, name: assignment.asset.name }}
						capturedEvidenceId={returnDamageEvidenceId}
						oncaptured={({ evidenceId }) => {
							returnDamageEvidenceId = evidenceId;
						}}
					/>
				{/if}

				<div class="flex justify-end gap-2">
					<button
						type="button"
						onclick={() => (activeAction = 'none')}
						class="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700"
					>
						Batal
					</button>
					<button
						type="submit"
						disabled={submitting ||
							!returnEvidenceId ||
							(returnCondition === 'DAMAGED' && (!returnDamageEvidenceId || !returnNote.trim())) ||
							(hasAccessoryShortage && (!missingAccessoryDecisionRef.trim() || !returnNote.trim()))}
						class="rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white disabled:opacity-50"
					>
						{submitting
							? 'Memproses & Menerbitkan BAST-K...'
							: 'Selesaikan Penarikan & Terbitkan BAST-K'}
					</button>
				</div>
			</form>
		{/if}

		<!-- FORM KEHILANGAN (LOST) -->
		{#if activeAction === 'lost'}
			<form
				onsubmit={handleLostSubmit}
				class="space-y-4 rounded-xl border border-red-300 bg-red-50/40 p-5"
			>
				<h2 class="text-base font-bold text-red-950">
					Penutupan Custody karena Kehilangan (`LOST` — Tanpa BAST Pengembalian)
				</h2>
				<div>
					<label for="lost-ref" class="block text-xs font-semibold text-slate-800">
						Nomor Referensi Keputusan / Berita Acara Kehilangan (Wajib)
					</label>
					<input
						id="lost-ref"
						type="text"
						required
						minlength="3"
						maxlength="160"
						bind:value={lostDecisionRef}
						placeholder="Mis. SK-HILANG-IT-2026-004"
						class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
					/>
				</div>
				<div>
					<label for="lost-note" class="block text-xs font-semibold text-slate-800">
						Kronologi &amp; Hasil Penelusuran (Wajib)
					</label>
					<textarea
						id="lost-note"
						rows="2"
						required
						minlength="5"
						maxlength="1000"
						bind:value={lostNote}
						placeholder="Ringkasan hasil pemeriksaan kehilangan..."
						class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
					></textarea>
				</div>
				<div class="flex justify-end gap-2">
					<button
						type="button"
						onclick={() => (activeAction = 'none')}
						class="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700"
					>
						Batal
					</button>
					<button
						type="submit"
						disabled={submitting || lostDecisionRef.trim().length < 3 || lostNote.trim().length < 5}
						class="rounded-lg bg-red-700 px-4 py-2 text-xs font-semibold text-white disabled:opacity-50"
					>
						{submitting ? 'Menyimpan...' : 'Tetapkan Hilang & Tutup Custody'}
					</button>
				</div>
			</form>
		{/if}

		<!-- TIMELINE RIWAYAT KEJADIAN CUSTODY -->
		<div class="rounded-xl border border-slate-200 bg-white p-5 shadow-xs space-y-3">
			<h2 class="text-base font-bold text-slate-900">
				Riwayat Kejadian Custody ({assignment.events.length})
			</h2>
			<div class="divide-y divide-slate-200">
				{#each assignment.events as ev (ev.id)}
					<div class="py-3 text-xs space-y-1">
						<div class="flex flex-wrap items-center justify-between gap-2">
							<div class="font-bold text-slate-900">
								{CustodyEventKindLabels[ev.kind]}
								{#if ev.condition}
									· Kondisi: {ev.condition === 'DAMAGED' ? 'Rusak' : 'Normal'}
								{/if}
							</div>
							<div class="text-slate-500">
								{new Date(ev.occurredAt).toLocaleString('id-ID')} · Petugas:
								{ev.actor?.name ?? '-'}
							</div>
						</div>
						{#if ev.note}
							<div class="text-slate-700">Catatan: {ev.note}</div>
						{/if}
						{#if ev.decisionRef}
							<div class="font-mono text-amber-900">Referensi Keputusan: {ev.decisionRef}</div>
						{/if}
						<div class="flex flex-wrap gap-3 pt-1">
							{#if ev.document}
								<a
									href={`/api/v1/custody-documents/${ev.document.id}/pdf`}
									target="_blank"
									rel="noreferrer"
									class="font-semibold text-teal-800 underline"
								>
									Unduh PDF {ev.document.documentNo}
								</a>
							{/if}
							{#if ev.evidenceSignedUrl}
								<a
									href={ev.evidenceSignedUrl}
									target="_blank"
									rel="noreferrer"
									class="font-semibold text-blue-700 underline"
								>
									Lihat Foto Bukti
								</a>
							{/if}
							{#if ev.damageSignedUrl}
								<a
									href={ev.damageSignedUrl}
									target="_blank"
									rel="noreferrer"
									class="font-semibold text-red-700 underline"
								>
									Lihat Foto Detail Kerusakan
								</a>
							{/if}
						</div>
					</div>
				{/each}
			</div>
		</div>
	{/if}
</div>
