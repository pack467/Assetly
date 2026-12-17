<script lang="ts">
	import { onMount } from 'svelte';

	type ReportKind = 'loans' | 'overdue' | 'maintenance' | 'shifts' | 'risk' | 'assets';

	interface FilterOption {
		id: string;
		name: string;
	}

	interface JobRunRecord {
		id: string;
		jobName: string;
		startedAt: string;
		finishedAt: string | null;
		ok: boolean;
		summary: Record<string, unknown> | null;
		errorText: string | null;
	}

	interface NotificationRecord {
		id: string;
		dedupeKey: string;
		eventType: string;
		channel: 'IN_APP' | 'TELEGRAM' | 'WHATSAPP';
		destination: string | null;
		subject: string | null;
		body: string;
		status: 'PENDING' | 'SENT' | 'FAILED' | 'SKIPPED';
		errorMessage: string | null;
		attempts: number;
		sentAt: string | null;
		createdAt: string;
	}

	const REPORT_TABS: Array<{ kind: ReportKind; label: string }> = [
		{ kind: 'loans', label: 'Riwayat Peminjaman' },
		{ kind: 'overdue', label: 'Keterlambatan' },
		{ kind: 'maintenance', label: 'Perbaikan & Biaya' },
		{ kind: 'shifts', label: 'Laporan Shift' },
		{ kind: 'risk', label: 'Daftar Risiko' },
		{ kind: 'assets', label: 'Inventaris Barang' }
	];

	let activeSection = $state<'reports' | 'jobs'>('reports');

	// State Laporan
	let selectedKind = $state<ReportKind>('loans');
	let filterFrom = $state('');
	let filterTo = $state('');
	let filterLocationId = $state('');
	let filterCategoryId = $state('');
	let locations = $state<FilterOption[]>([]);
	let categories = $state<FilterOption[]>([]);

	let reportLoading = $state(true);
	let reportTitle = $state('');
	let reportSubtitle = $state('');
	let reportSummary = $state<Record<string, number | string>>({});
	let reportColumns = $state<string[]>([]);
	let reportRows = $state<string[][]>([]);

	// State Job & Notifikasi
	let jobsLoading = $state(false);
	let jobRuns = $state<JobRunRecord[]>([]);
	let notifications = $state<NotificationRecord[]>([]);
	let channelsConfigured = $state({ telegram: false, whatsapp: false });
	let triggeringJob = $state(false);
	let testChannel = $state<'IN_APP' | 'TELEGRAM' | 'WHATSAPP'>('IN_APP');
	let testDestination = $state('');
	let testMessage = $state('Pesan uji notifikasi dari panel Admin ITAM');
	let sendingTest = $state(false);

	let errorMsg = $state('');
	let successMsg = $state('');

	function buildReportQueryString(format: 'json' | 'csv' | 'xlsx' | 'pdf'): string {
		const params = new URLSearchParams({ format, pageSize: '200' });
		if (filterFrom) params.set('from', filterFrom);
		if (filterTo) params.set('to', filterTo);
		if (filterLocationId) params.set('locationId', filterLocationId);
		if (filterCategoryId) params.set('categoryId', filterCategoryId);
		return params.toString();
	}

	async function loadMasterFilters() {
		try {
			const [locRes, catRes] = await Promise.all([
				fetch('/api/v1/locations'),
				fetch('/api/v1/categories')
			]);
			if (locRes.ok) {
				const d = await locRes.json();
				locations = d.items ?? [];
			}
			if (catRes.ok) {
				const d = await catRes.json();
				categories = d.items ?? [];
			}
		} catch {
			// Abaikan
		}
	}

	async function loadReportPreview() {
		reportLoading = true;
		errorMsg = '';
		try {
			const res = await fetch(`/api/v1/reports/${selectedKind}?${buildReportQueryString('json')}`);
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal memuat pratinjau laporan.';
				return;
			}
			reportTitle = data.title ?? '';
			reportSubtitle = data.subtitle ?? '';
			reportSummary = data.summary ?? {};
			reportColumns = data.columns ?? [];
			reportRows = data.rows ?? [];
		} catch {
			errorMsg = 'Gagal terhubung ke server saat memuat laporan.';
		} finally {
			reportLoading = false;
		}
	}

	async function loadJobsAndNotifications() {
		jobsLoading = true;
		errorMsg = '';
		try {
			const [jobsRes, notifRes] = await Promise.all([
				fetch('/api/v1/admin/jobs?pageSize=20'),
				fetch('/api/v1/admin/notifications?pageSize=25')
			]);
			if (jobsRes.ok) {
				const jd = await jobsRes.json();
				jobRuns = jd.items ?? [];
			}
			if (notifRes.ok) {
				const nd = await notifRes.json();
				notifications = nd.items ?? [];
				channelsConfigured = nd.channelsConfigured ?? { telegram: false, whatsapp: false };
			}
		} catch {
			errorMsg = 'Gagal memuat status job terjadwal dan log notifikasi.';
		} finally {
			jobsLoading = false;
		}
	}

	async function handleTriggerJob(
		jobName:
			| 'OVERDUE_ESCALATION'
			| 'PERIODIC_MAINTENANCE'
			| 'EVIDENCE_RETENTION'
			| 'ALL_M5'
			| 'LICENSE_EXPIRY'
	) {
		errorMsg = '';
		successMsg = '';
		triggeringJob = true;
		try {
			const res = await fetch('/api/v1/admin/jobs', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ jobName })
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal memicu job terjadwal.';
				return;
			}
			if (jobName === 'LICENSE_EXPIRY') {
				const result = data.results.LICENSE_EXPIRY;
				if (!result.ok) errorMsg = 'Pengingat lisensi gagal diproses. Periksa riwayat job.';
				else
					successMsg =
						'Lisensi · terkirim ' +
						result.summary.sent +
						', gagal ' +
						result.summary.failed +
						', dilewati ' +
						result.summary.skipped +
						'.';
			} else successMsg = `Job ${jobName} selesai dijalankan secara manual.`;
			await loadJobsAndNotifications();
		} finally {
			triggeringJob = false;
		}
	}

	async function handleSendTestNotification(e: SubmitEvent) {
		e.preventDefault();
		errorMsg = '';
		successMsg = '';
		sendingTest = true;
		try {
			const res = await fetch('/api/v1/admin/notifications/test', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					channel: testChannel,
					destination: testDestination.trim() || null,
					message: testMessage.trim()
				})
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal mengirim uji notifikasi.';
				return;
			}
			successMsg = `Uji notifikasi (${data.delivery.channel}) tercatat dengan status: ${data.delivery.status}.`;
			await loadJobsAndNotifications();
		} finally {
			sendingTest = false;
		}
	}

	onMount(async () => {
		await loadMasterFilters();
		await Promise.all([loadReportPreview(), loadJobsAndNotifications()]);
	});
</script>

<div class="space-y-6">
	<div class="flex flex-wrap items-start justify-between gap-4">
		<div>
			<h1 class="text-2xl font-bold text-slate-900">
				Pusat Laporan, Ekspor, & Otomasi Job Terjadwal
			</h1>
			<p class="mt-1 text-sm text-slate-600">
				Unduh laporan operasional dalam format CSV, Excel (.XLSX), atau PDF, serta pantau job
				keterlambatan, perawatan berkala, retensi foto, dan log notifikasi (Bagian 13 & 14).
			</p>
		</div>
		<div class="inline-flex rounded-xl border border-slate-200 bg-white p-1 shadow-2xs">
			<button
				type="button"
				onclick={() => (activeSection = 'reports')}
				class="rounded-lg px-4 py-1.5 text-xs font-bold {activeSection === 'reports'
					? 'bg-slate-900 text-white'
					: 'text-slate-700 hover:bg-slate-50'}"
			>
				Laporan & Ekspor
			</button>
			<button
				type="button"
				onclick={() => {
					activeSection = 'jobs';
					loadJobsAndNotifications();
				}}
				class="rounded-lg px-4 py-1.5 text-xs font-bold {activeSection === 'jobs'
					? 'bg-slate-900 text-white'
					: 'text-slate-700 hover:bg-slate-50'}"
			>
				Job Terjadwal & Notifikasi
			</button>
		</div>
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

	{#if activeSection === 'reports'}
		<div class="flex flex-wrap gap-2">
			{#each REPORT_TABS as tab (tab.kind)}
				<button
					type="button"
					onclick={() => {
						selectedKind = tab.kind;
						loadReportPreview();
					}}
					class="rounded-lg border px-3.5 py-2 text-xs font-bold {selectedKind === tab.kind
						? 'border-slate-900 bg-slate-900 text-white'
						: 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'}"
				>
					{tab.label}
				</button>
			{/each}
		</div>

		<form
			onsubmit={(e) => {
				e.preventDefault();
				loadReportPreview();
			}}
			class="flex flex-wrap items-end justify-between gap-4 rounded-xl border border-slate-200 bg-white p-4 shadow-xs"
		>
			<div class="flex flex-wrap items-end gap-3">
				<div>
					<label for="rp-from" class="block text-xs font-medium text-slate-600">Dari Tanggal</label>
					<input
						id="rp-from"
						type="date"
						bind:value={filterFrom}
						class="mt-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
					/>
				</div>
				<div>
					<label for="rp-to" class="block text-xs font-medium text-slate-600">Sampai Tanggal</label>
					<input
						id="rp-to"
						type="date"
						bind:value={filterTo}
						class="mt-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
					/>
				</div>
				<div>
					<label for="rp-loc" class="block text-xs font-medium text-slate-600">Lokasi</label>
					<select
						id="rp-loc"
						bind:value={filterLocationId}
						class="mt-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
					>
						<option value="">Semua Lokasi</option>
						{#each locations as loc (loc.id)}
							<option value={loc.id}>{loc.name}</option>
						{/each}
					</select>
				</div>
				<div>
					<label for="rp-cat" class="block text-xs font-medium text-slate-600">Kategori</label>
					<select
						id="rp-cat"
						bind:value={filterCategoryId}
						class="mt-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
					>
						<option value="">Semua Kategori</option>
						{#each categories as cat (cat.id)}
							<option value={cat.id}>{cat.name}</option>
						{/each}
					</select>
				</div>
				<button
					type="submit"
					class="rounded-lg bg-slate-900 px-4 py-1.5 text-sm font-medium text-white hover:bg-slate-800"
				>
					Tampilkan
				</button>
			</div>

			<div class="flex flex-wrap gap-2">
				<a
					href={`/api/v1/reports/${selectedKind}?${buildReportQueryString('csv')}`}
					class="rounded-lg border border-slate-300 bg-white px-3.5 py-1.5 text-xs font-bold text-slate-800 hover:bg-slate-50"
				>
					Unduh CSV
				</a>
				<a
					href={`/api/v1/reports/${selectedKind}?${buildReportQueryString('xlsx')}`}
					class="rounded-lg border border-emerald-700 bg-emerald-700 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-emerald-800"
				>
					Unduh Excel (.XLSX)
				</a>
				<a
					href={`/api/v1/reports/${selectedKind}?${buildReportQueryString('pdf')}`}
					class="rounded-lg border border-slate-900 bg-slate-900 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-slate-800"
				>
					Unduh PDF
				</a>
			</div>
		</form>

		<div class="rounded-xl border border-slate-200 bg-white p-5 shadow-xs space-y-4">
			<div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
				<div>
					<h2 class="text-base font-bold text-slate-900">{reportTitle || 'Pratinjau Laporan'}</h2>
					<p class="text-xs text-slate-500">{reportSubtitle}</p>
				</div>
				<div class="flex flex-wrap gap-2 text-xs">
					{#each Object.entries(reportSummary) as [k, v] (k)}
						<span class="rounded-lg bg-slate-100 px-2.5 py-1 font-semibold text-slate-800">
							{k}: {typeof v === 'number' ? v.toLocaleString('id-ID') : v}
						</span>
					{/each}
				</div>
			</div>

			{#if reportLoading}
				<p class="text-sm text-slate-500">Memuat pratinjau laporan...</p>
			{:else if reportRows.length === 0}
				<p class="py-6 text-center text-sm text-slate-500">
					Tidak ada baris data pada periode/filter yang dipilih.
				</p>
			{:else}
				<div class="overflow-x-auto">
					<table class="w-full text-left text-xs">
						<thead class="border-b border-slate-200 bg-slate-50 font-bold text-slate-700">
							<tr>
								{#each reportColumns as col (col)}
									<th class="px-3 py-2.5">{col}</th>
								{/each}
							</tr>
						</thead>
						<tbody class="divide-y divide-slate-100">
							{#each reportRows as row, rIdx (rIdx)}
								<tr class="hover:bg-slate-50">
									{#each row as cell, cIdx (cIdx)}
										<td class="px-3 py-2 text-slate-700">{cell}</td>
									{/each}
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			{/if}
		</div>
	{:else}
		<!-- PANEL JOB TERJADWAL & NOTIFIKASI TELEGRAM/WA -->
		<div class="grid grid-cols-1 gap-6 lg:grid-cols-2">
			<div class="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
				<div>
					<h2 class="text-base font-bold text-slate-900">Pemicu Manual & Riwayat Job Terjadwal</h2>
					<p class="mt-0.5 text-xs text-slate-500">
						Seluruh job bersifat idempoten dan aman dijalankan ulang kapan saja.
					</p>
				</div>

				<div class="flex flex-wrap gap-2">
					<button
						type="button"
						disabled={triggeringJob}
						onclick={() => handleTriggerJob('OVERDUE_ESCALATION')}
						class="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50"
					>
						Jalankan Evaluasi Terlambat
					</button>
					<button
						type="button"
						disabled={triggeringJob}
						onclick={() => handleTriggerJob('PERIODIC_MAINTENANCE')}
						class="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50"
					>
						Jalankan Servis Berkala
					</button>
					<button
						type="button"
						disabled={triggeringJob}
						onclick={() => handleTriggerJob('EVIDENCE_RETENTION')}
						class="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50"
					>
						Jalankan Retensi Foto (BR-18)
					</button>
					<button
						type="button"
						disabled={triggeringJob}
						onclick={() => handleTriggerJob('LICENSE_EXPIRY')}
						class="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-bold text-white hover:bg-slate-800 disabled:opacity-50"
					>
						Pengingat lisensi
					</button>
					<button
						type="button"
						disabled={triggeringJob}
						onclick={() => handleTriggerJob('ALL_M5')}
						class="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-bold text-white hover:bg-slate-800 disabled:opacity-50"
					>
						Jalankan Semua Job M5
					</button>
				</div>

				{#if jobsLoading}
					<p class="text-xs text-slate-500">Memuat riwayat job...</p>
				{:else if jobRuns.length === 0}
					<p class="text-xs text-slate-500">Belum ada riwayat eksekusi job terjadwal.</p>
				{:else}
					<div class="max-h-80 space-y-2 overflow-y-auto pr-1">
						{#each jobRuns as jr (jr.id)}
							<div class="rounded-lg border border-slate-100 bg-slate-50 p-3 text-xs">
								<div class="flex items-center justify-between">
									<span class="font-mono font-bold text-slate-900">{jr.jobName}</span>
									<span
										class="rounded-full px-2 py-0.5 text-[11px] font-bold {jr.ok
											? 'bg-emerald-100 text-emerald-800'
											: 'bg-red-100 text-red-800'}"
									>
										{jr.ok ? 'OK' : 'GAGAL'}
									</span>
								</div>
								<div class="mt-1 text-slate-500">
									Waktu: {new Date(jr.startedAt).toLocaleString('id-ID')}
								</div>
								{#if jr.summary}
									<div class="mt-1 font-mono text-[11px] text-slate-700">
										{JSON.stringify(jr.summary)}
									</div>
								{/if}
								{#if jr.errorText}
									<div class="mt-1 text-red-700">{jr.errorText}</div>
								{/if}
							</div>
						{/each}
					</div>
				{/if}
			</div>

			<div class="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
				<div class="flex flex-wrap items-start justify-between gap-2">
					<div>
						<h2 class="text-base font-bold text-slate-900">
							Log Pengiriman & Uji Notifikasi (Telegram / WA)
						</h2>
						<p class="mt-0.5 text-xs text-slate-500">
							Telegram:
							<strong>{channelsConfigured.telegram ? 'Terkonfigurasi' : 'Belum diatur'}</strong>
							· WhatsApp Webhook:
							<strong>{channelsConfigured.whatsapp ? 'Terkonfigurasi' : 'Belum diatur'}</strong>
						</p>
					</div>
				</div>

				<form onsubmit={handleSendTestNotification} class="space-y-2.5 rounded-lg bg-slate-50 p-3">
					<div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
						<div>
							<label for="nt-ch" class="block text-xs font-semibold text-slate-700">Kanal</label>
							<select
								id="nt-ch"
								bind:value={testChannel}
								class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
							>
								<option value="IN_APP">IN_APP (Internal)</option>
								<option value="TELEGRAM">TELEGRAM Bot API</option>
								<option value="WHATSAPP">WHATSAPP Webhook</option>
							</select>
						</div>
						<div>
							<label for="nt-dst" class="block text-xs font-semibold text-slate-700">
								Tujuan Override (Opsional)
							</label>
							<input
								id="nt-dst"
								type="text"
								bind:value={testDestination}
								placeholder="Chat ID / No. WA..."
								class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
							/>
						</div>
					</div>
					<div class="flex gap-2">
						<input
							type="text"
							required
							minlength="3"
							bind:value={testMessage}
							class="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
						/>
						<button
							type="submit"
							disabled={sendingTest}
							class="shrink-0 rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-bold text-white disabled:opacity-50"
						>
							{sendingTest ? '...' : 'Kirim Tes'}
						</button>
					</div>
				</form>

				{#if notifications.length === 0}
					<p class="text-xs text-slate-500">Belum ada log pengiriman notifikasi.</p>
				{:else}
					<div class="max-h-72 space-y-2 overflow-y-auto pr-1">
						{#each notifications as n (n.id)}
							<div class="rounded-lg border border-slate-100 bg-slate-50 p-3 text-xs">
								<div class="flex items-center justify-between gap-2">
									<span class="font-semibold text-slate-900">
										[{n.channel}] {n.eventType}
									</span>
									<span
										class="rounded-full px-2 py-0.5 text-[11px] font-bold {n.status === 'SENT'
											? 'bg-emerald-100 text-emerald-800'
											: n.status === 'FAILED'
												? 'bg-red-100 text-red-800'
												: 'bg-slate-200 text-slate-700'}"
									>
										{n.status}
									</span>
								</div>
								<div class="mt-1 text-slate-700">{n.body}</div>
								{#if n.errorMessage}
									<div class="mt-1 text-[11px] text-amber-900">Catatan: {n.errorMessage}</div>
								{/if}
								<div class="mt-1 text-[11px] text-slate-500">
									{new Date(n.createdAt).toLocaleString('id-ID')}
								</div>
							</div>
						{/each}
					</div>
				{/if}
			</div>
		</div>
	{/if}
</div>
