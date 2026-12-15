<script lang="ts">
	import { onMount } from 'svelte';
	import { OutageSeverityLabels, OutageStatusLabels } from '$lib/shared/enums';

	interface OutageRow {
		id: string;
		title: string;
		message: string;
		serviceName: string;
		vendorName: string | null;
		severity: keyof typeof OutageSeverityLabels;
		status: keyof typeof OutageStatusLabels;
		showBanner: boolean;
		startedAt: string;
		estimatedUpAt: string | null;
		resolvedAt: string | null;
		downtimeMinutes: number | null;
		rootCauseNote: string | null;
		createdBy: { id: string; name: string } | null;
		resolvedBy: { id: string; name: string } | null;
	}

	let outages = $state<OutageRow[]>([]);
	let summary = $state({
		activeCount: 0,
		resolvedCount: 0,
		totalDowntimeMinutes: 0
	});
	let loading = $state(true);
	let errorMsg = $state('');
	let successMsg = $state('');

	// Filter
	let filterStatus = $state('');
	let filterSearch = $state('');

	// Form buat pengumuman gangguan baru
	let showCreateForm = $state(false);
	let title = $state('');
	let serviceName = $state('');
	let vendorName = $state('');
	let severity = $state<keyof typeof OutageSeverityLabels>('MAJOR_OUTAGE');
	let message = $state('');
	let startedAtLocal = $state('');
	let estimatedUpLocal = $state('');
	let showBanner = $state(true);
	let rootCauseNote = $state('');
	let creating = $state(false);

	// Panel Selesaikan Gangguan (RESOLVED + Post-Mortem)
	let resolvingId = $state<string | null>(null);
	let resolveTimeLocal = $state('');
	let resolveRootCause = $state('');
	let savingId = $state<string | null>(null);

	function toLocalDateTimeInput(date = new Date()): string {
		const pad = (n: number) => String(n).padStart(2, '0');
		return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
	}

	function formatDuration(minutes: number | null): string {
		if (minutes === null || minutes === undefined) return '-';
		if (minutes < 60) return `${minutes} menit`;
		const h = Math.floor(minutes / 60);
		const m = minutes % 60;
		return m > 0 ? `${h} jam ${m} menit` : `${h} jam`;
	}

	async function loadOutages() {
		loading = true;
		errorMsg = '';
		try {
			const params = new URLSearchParams({ pageSize: '50' });
			if (filterStatus) params.set('status', filterStatus);
			if (filterSearch.trim()) params.set('search', filterSearch.trim());

			const res = await fetch(`/api/v1/outages?${params.toString()}`);
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal memuat daftar pengumuman gangguan.';
				return;
			}
			outages = data.items ?? [];
			summary = data.summary ?? { activeCount: 0, resolvedCount: 0, totalDowntimeMinutes: 0 };
		} catch {
			errorMsg = 'Terjadi kesalahan jaringan saat memuat data gangguan.';
		} finally {
			loading = false;
		}
	}

	async function handleCreateOutage(e: SubmitEvent) {
		e.preventDefault();
		errorMsg = '';
		successMsg = '';
		creating = true;
		try {
			const res = await fetch('/api/v1/outages', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					title: title.trim(),
					serviceName: serviceName.trim(),
					vendorName: vendorName.trim() || null,
					severity,
					message: message.trim(),
					showBanner,
					...(startedAtLocal ? { startedAt: new Date(startedAtLocal).toISOString() } : {}),
					...(estimatedUpLocal ? { estimatedUpAt: new Date(estimatedUpLocal).toISOString() } : {}),
					rootCauseNote: rootCauseNote.trim() || null
				})
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal menerbitkan pengumuman gangguan.';
				return;
			}
			successMsg = `Pengumuman gangguan "${data.outage.title}" berhasil diterbitkan.`;
			title = '';
			serviceName = '';
			vendorName = '';
			message = '';
			estimatedUpLocal = '';
			rootCauseNote = '';
			showCreateForm = false;
			await loadOutages();
			window.dispatchEvent(new CustomEvent('itam:outage-changed'));
		} catch {
			errorMsg = 'Terjadi kesalahan jaringan saat menyimpan pengumuman gangguan.';
		} finally {
			creating = false;
		}
	}

	async function handleToggleBanner(row: OutageRow) {
		errorMsg = '';
		successMsg = '';
		savingId = row.id;
		try {
			const res = await fetch(`/api/v1/outages/${row.id}`, {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ showBanner: !row.showBanner })
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal mengubah status tampil banner.';
				return;
			}
			await loadOutages();
			window.dispatchEvent(new CustomEvent('itam:outage-changed'));
		} catch {
			errorMsg = 'Terjadi kesalahan jaringan saat memperbarui banner.';
		} finally {
			savingId = null;
		}
	}

	function openResolvePanel(row: OutageRow) {
		resolvingId = row.id;
		resolveTimeLocal = toLocalDateTimeInput(new Date());
		resolveRootCause = row.rootCauseNote ?? '';
	}

	async function handleResolveSubmit(e: SubmitEvent, row: OutageRow) {
		e.preventDefault();
		errorMsg = '';
		successMsg = '';
		savingId = row.id;
		try {
			const res = await fetch(`/api/v1/outages/${row.id}`, {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					status: 'RESOLVED',
					showBanner: false,
					resolvedAt: resolveTimeLocal
						? new Date(resolveTimeLocal).toISOString()
						: new Date().toISOString(),
					rootCauseNote: resolveRootCause.trim() || null
				})
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal menyelesaikan log gangguan.';
				return;
			}
			resolvingId = null;
			successMsg = `Gangguan "${data.outage.serviceName}" ditandai pulih (Downtime tercatat: ${formatDuration(data.outage.downtimeMinutes)}).`;
			await loadOutages();
			window.dispatchEvent(new CustomEvent('itam:outage-changed'));
		} catch {
			errorMsg = 'Terjadi kesalahan jaringan saat menyelesaikan gangguan.';
		} finally {
			savingId = null;
		}
	}

	onMount(() => {
		startedAtLocal = toLocalDateTimeInput(new Date());
		loadOutages();
	});
</script>

<div class="space-y-6">
	<div class="flex flex-wrap items-start justify-between gap-4">
		<div>
			<h1 class="text-2xl font-bold text-slate-900">
				Banner Gangguan Massal & Log Downtime ISP/Server
			</h1>
			<p class="mt-1 text-sm text-slate-600">
				Siarkan pengumuman gangguan aktif di atas portal Web, aplikasi HP, dan halaman QR Lapor
				Cepat untuk mencegah tiket duplikat, sekaligus merekam durasi downtime evaluasi SLA vendor.
			</p>
		</div>
		<button
			type="button"
			onclick={() => {
				startedAtLocal = toLocalDateTimeInput(new Date());
				showCreateForm = !showCreateForm;
			}}
			class="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800"
		>
			{showCreateForm ? 'Tutup Form' : '+ Umumkan Gangguan Baru'}
		</button>
	</div>

	<!-- RINGKASAN KPI DOWNTIME -->
	<div class="grid grid-cols-1 gap-4 sm:grid-cols-3">
		<div class="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
			<div class="text-xs font-semibold text-slate-500">Gangguan Aktif Saat Ini</div>
			<div
				class="mt-1 text-2xl font-extrabold {summary.activeCount > 0
					? 'text-red-700'
					: 'text-emerald-700'}"
			>
				{summary.activeCount}
			</div>
		</div>
		<div class="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
			<div class="text-xs font-semibold text-slate-500">Insiden Telah Pulih (Log Historis)</div>
			<div class="mt-1 text-2xl font-extrabold text-slate-900">{summary.resolvedCount}</div>
		</div>
		<div class="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
			<div class="text-xs font-semibold text-slate-500">Akumulasi Downtime Tercatat</div>
			<div class="mt-1 text-2xl font-extrabold text-slate-900">
				{formatDuration(summary.totalDowntimeMinutes)}
			</div>
		</div>
	</div>

	{#if errorMsg}
		<div class="rounded-lg border border-red-200 bg-red-50 p-3.5 text-sm font-medium text-red-700">
			{errorMsg}
		</div>
	{/if}
	{#if successMsg}
		<div
			class="rounded-lg border border-emerald-200 bg-emerald-50 p-3.5 text-sm font-medium text-emerald-800"
		>
			{successMsg}
		</div>
	{/if}

	{#if showCreateForm}
		<form
			class="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
			onsubmit={handleCreateOutage}
		>
			<h2 class="text-base font-bold text-slate-900">Umumkan Gangguan Massal Baru</h2>

			<div class="grid grid-cols-1 gap-4 md:grid-cols-3">
				<div>
					<label for="o-service" class="block text-xs font-semibold text-slate-700">
						Layanan Terdampak *
					</label>
					<input
						id="o-service"
						type="text"
						required
						bind:value={serviceName}
						placeholder="Mis. Internet ISP Utama / Server ERP"
						class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
					/>
				</div>

				<div>
					<label for="o-vendor" class="block text-xs font-semibold text-slate-700">
						Nama Vendor / Penyedia (Opsional)
					</label>
					<input
						id="o-vendor"
						type="text"
						bind:value={vendorName}
						placeholder="Mis. Biznet / Telkom Astinet"
						class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
					/>
				</div>

				<div>
					<label for="o-sev" class="block text-xs font-semibold text-slate-700">
						Tingkat Dampak
					</label>
					<select
						id="o-sev"
						bind:value={severity}
						class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
					>
						{#each Object.entries(OutageSeverityLabels) as [k, label] (k)}
							<option value={k}>{label}</option>
						{/each}
					</select>
				</div>

				<div class="md:col-span-3">
					<label for="o-title" class="block text-xs font-semibold text-slate-700">
						Judul Banner Pengumuman *
					</label>
					<input
						id="o-title"
						type="text"
						required
						minlength="3"
						bind:value={title}
						placeholder="Mis. Koneksi Internet Gedung Pusat Melambat (Failover Backup)"
						class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
					/>
				</div>

				<div class="md:col-span-3">
					<label for="o-msg" class="block text-xs font-semibold text-slate-700">
						Pesan Publik untuk Pengguna *
					</label>
					<textarea
						id="o-msg"
						rows="2"
						required
						minlength="3"
						bind:value={message}
						placeholder="Jelaskan dampak singkat bagi karyawan dan himbauan selama perbaikan berlangsung..."
						class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
					></textarea>
				</div>

				<div>
					<label for="o-start" class="block text-xs font-semibold text-slate-700">
						Waktu Mulai Gangguan
					</label>
					<input
						id="o-start"
						type="datetime-local"
						bind:value={startedAtLocal}
						class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
					/>
				</div>

				<div>
					<label for="o-est" class="block text-xs font-semibold text-slate-700">
						Estimasi Pulih (Opsional)
					</label>
					<input
						id="o-est"
						type="datetime-local"
						bind:value={estimatedUpLocal}
						class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
					/>
				</div>

				<div class="flex items-end pb-2">
					<label class="inline-flex items-center gap-2 text-sm font-semibold text-slate-800">
						<input type="checkbox" bind:checked={showBanner} class="rounded border-slate-300" />
						Tampilkan di Broadcast Banner Global
					</label>
				</div>

				<div class="md:col-span-3">
					<label for="o-rc" class="block text-xs font-semibold text-amber-900">
						Catatan Teknis / Nomor Tiket Vendor Internal (Rahasia — Tidak Pernah Ditampilkan ke
						Publik/Peminjam)
					</label>
					<textarea
						id="o-rc"
						rows="2"
						bind:value={rootCauseNote}
						placeholder="Mis. Tiket NOC #88122, putus jalur FO di gardu selatan..."
						class="mt-1 w-full rounded-lg border border-amber-300 bg-amber-50/40 px-3 py-2 text-sm"
					></textarea>
				</div>
			</div>

			<div class="flex justify-end gap-2">
				<button
					type="button"
					onclick={() => (showCreateForm = false)}
					class="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-700"
				>
					Batal
				</button>
				<button
					type="submit"
					disabled={creating}
					class="rounded-lg bg-slate-900 px-5 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
				>
					{creating ? 'Menyimpan...' : 'Terbitkan Pengumuman'}
				</button>
			</div>
		</form>
	{/if}

	<!-- FILTER RIWAYAT -->
	<div
		class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-2xs"
	>
		<div class="flex flex-wrap items-center gap-3">
			<select
				bind:value={filterStatus}
				onchange={loadOutages}
				class="rounded-lg border border-slate-300 px-3 py-2 text-sm"
			>
				<option value="">Semua Status</option>
				<option value="ACTIVE">{OutageStatusLabels.ACTIVE}</option>
				<option value="RESOLVED">{OutageStatusLabels.RESOLVED}</option>
			</select>
			<input
				type="text"
				bind:value={filterSearch}
				placeholder="Cari layanan / vendor / judul..."
				class="rounded-lg border border-slate-300 px-3 py-2 text-sm"
			/>
			<button
				type="button"
				onclick={loadOutages}
				class="rounded-lg bg-slate-900 px-4 py-2 text-xs font-bold text-white"
			>
				Filter
			</button>
		</div>
		<span class="text-xs text-slate-500">Total {outages.length} catatan gangguan</span>
	</div>

	<!-- DAFTAR GANGGUAN & LOG DOWNTIME -->
	<div class="space-y-3">
		{#if loading}
			<div
				class="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500"
			>
				Memuat daftar gangguan & riwayat downtime...
			</div>
		{:else if outages.length === 0}
			<div
				class="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500"
			>
				Belum ada catatan gangguan massal atau riwayat downtime.
			</div>
		{:else}
			{#each outages as row (row.id)}
				<div class="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs space-y-3">
					<div class="flex flex-wrap items-start justify-between gap-3">
						<div>
							<div class="flex flex-wrap items-center gap-2">
								<span
									class="rounded-full px-2.5 py-0.5 text-xs font-bold {row.status === 'ACTIVE'
										? 'bg-red-100 text-red-800'
										: 'bg-emerald-100 text-emerald-800'}"
								>
									{OutageStatusLabels[row.status]}
								</span>
								<span
									class="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-semibold text-slate-700"
								>
									{OutageSeverityLabels[row.severity]}
								</span>
								<span class="text-xs font-bold text-slate-700">
									{row.serviceName}
									{row.vendorName ? `(${row.vendorName})` : ''}
								</span>
								{#if row.showBanner && row.status === 'ACTIVE'}
									<span
										class="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-bold text-amber-900"
									>
										Banner Tampil Aktif
									</span>
								{/if}
							</div>
							<h3 class="mt-1.5 text-base font-bold text-slate-900">{row.title}</h3>
							<p class="mt-0.5 text-sm text-slate-700">{row.message}</p>
						</div>

						{#if row.status === 'ACTIVE'}
							<div class="flex flex-wrap gap-2">
								<button
									type="button"
									disabled={savingId === row.id}
									onclick={() => handleToggleBanner(row)}
									class="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
								>
									{row.showBanner ? 'Sembunyikan Banner' : 'Tampilkan Banner'}
								</button>
								<button
									type="button"
									onclick={() => openResolvePanel(row)}
									class="rounded-lg bg-emerald-700 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-emerald-800"
								>
									Tandai Pulih (RESOLVED)
								</button>
							</div>
						{:else}
							<div class="rounded-lg bg-slate-50 px-3 py-2 text-right text-xs">
								<div class="text-slate-500">Durasi Downtime</div>
								<div class="text-sm font-extrabold text-slate-900">
									{formatDuration(row.downtimeMinutes)}
								</div>
							</div>
						{/if}
					</div>

					<div
						class="flex flex-wrap gap-x-6 gap-y-1 border-t border-slate-100 pt-2.5 text-xs text-slate-500"
					>
						<span
							>Mulai: <strong class="text-slate-700"
								>{new Date(row.startedAt).toLocaleString('id-ID')}</strong
							></span
						>
						{#if row.estimatedUpAt && row.status === 'ACTIVE'}
							<span
								>Estimasi Pulih: <strong class="text-slate-700"
									>{new Date(row.estimatedUpAt).toLocaleString('id-ID')}</strong
								></span
							>
						{/if}
						{#if row.resolvedAt}
							<span
								>Pulih: <strong class="text-slate-700"
									>{new Date(row.resolvedAt).toLocaleString('id-ID')}</strong
								></span
							>
						{/if}
					</div>

					{#if row.rootCauseNote}
						<div
							class="rounded-lg border border-amber-200 bg-amber-50/60 p-2.5 text-xs text-amber-950"
						>
							<strong>Catatan Post-Mortem Internal IT:</strong>
							{row.rootCauseNote}
						</div>
					{/if}

					{#if resolvingId === row.id}
						<form
							class="space-y-3 rounded-xl border border-emerald-200 bg-emerald-50/50 p-4"
							onsubmit={(e) => handleResolveSubmit(e, row)}
						>
							<div class="text-xs font-extrabold text-emerald-950">
								Selesaikan Gangguan & Hitung Otomatis Durasi Downtime
							</div>
							<div class="grid grid-cols-1 gap-3 md:grid-cols-2">
								<div>
									<label
										for={`res-at-${row.id}`}
										class="block text-xs font-semibold text-slate-700"
									>
										Waktu Layanan Pulih
									</label>
									<input
										id={`res-at-${row.id}`}
										type="datetime-local"
										required
										bind:value={resolveTimeLocal}
										class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
									/>
								</div>
								<div>
									<label
										for={`res-rc-${row.id}`}
										class="block text-xs font-semibold text-slate-700"
									>
										Catatan Penyebab / Evaluasi SLA Vendor (Internal IT)
									</label>
									<input
										id={`res-rc-${row.id}`}
										type="text"
										bind:value={resolveRootCause}
										placeholder="Mis. Splicing FO vendor selesai, kompensasi SLA tercatat"
										class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
									/>
								</div>
							</div>
							<div class="flex justify-end gap-2">
								<button
									type="button"
									onclick={() => (resolvingId = null)}
									class="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700"
								>
									Batal
								</button>
								<button
									type="submit"
									disabled={savingId === row.id}
									class="rounded-lg bg-emerald-700 px-4 py-1.5 text-xs font-bold text-white hover:bg-emerald-800"
								>
									Simpan Pulih & Hitung Downtime
								</button>
							</div>
						</form>
					{/if}
				</div>
			{/each}
		{/if}
	</div>
</div>
