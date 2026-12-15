<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import type * as LeafletTypes from 'leaflet';
	import 'leaflet/dist/leaflet.css';
	import { RiskLevelLabels } from '$lib/shared/enums';

	interface OfficialLocation {
		id: string;
		name: string;
		latitude: number | null;
		longitude: number | null;
		radiusM: number;
	}

	interface RiskEvidenceRecord {
		id: string;
		purpose: string;
		user: { id: string; name: string; email: string; role: string } | null;
		linkedAsset: { id: string; code: string; name: string } | null;
		takenAtDevice: string;
		uploadedAtDevice: string | null;
		receivedAtServer: string;
		clockSkewSec: number | null;
		rawClockSkewSec: number | null;
		offlineDelaySec: number | null;
		gpsAvailable: boolean;
		latitude: number | null;
		longitude: number | null;
		accuracyM: number | null;
		isMockLocation: boolean;
		location: OfficialLocation | null;
		distanceToLocationM: number | null;
		riskLevel: keyof typeof RiskLevelLabels;
		riskReasons: string[];
		purgedAt: string | null;
		signedUrl: string | null;
	}

	const RISK_REASON_OPTIONS = [
		'MOCK_LOCATION',
		'CLOCK_SKEW',
		'CLOCK_SKEW_LARGE',
		'FAR_FROM_LOCATION',
		'FAR_FROM_LOCATION_LARGE',
		'IMPOSSIBLE_JUMP',
		'REPEATED_COORDS',
		'ZERO_ACCURACY',
		'NO_GPS',
		'OFFLINE_CAPTURE'
	];

	let items = $state<RiskEvidenceRecord[]>([]);
	let officialLocations = $state<OfficialLocation[]>([]);
	let counts = $state({ SUSPICIOUS: 0, NEEDS_REVIEW: 0, NORMAL: 0 });
	let loading = $state(true);
	let errorMsg = $state('');

	let filterRiskLevel = $state('');
	let filterReason = $state('');
	let filterLocationId = $state('');
	let filterOnlyCoords = $state(false);
	let filterFrom = $state('');
	let filterTo = $state('');

	let mapContainer = $state<HTMLDivElement | null>(null);
	let leafletMod: typeof LeafletTypes | null = null;
	let mapInstance: LeafletTypes.Map | null = null;
	let layerGroup: LeafletTypes.LayerGroup | null = null;

	function escapeHtml(raw: string): string {
		return raw
			.replace(/&/g, '&amp;')
			.replace(/</g, '&lt;')
			.replace(/>/g, '&gt;')
			.replace(/"/g, '&quot;')
			.replace(/'/g, '&#39;');
	}

	async function ensureMapInitialized() {
		if (typeof window === 'undefined' || !mapContainer) return;
		if (!leafletMod) {
			const imported = await import('leaflet');
			leafletMod = (imported.default ?? imported) as typeof LeafletTypes;
		}
		if (!mapInstance && leafletMod) {
			mapInstance = leafletMod.map(mapContainer).setView([-6.2, 106.8166], 12);
			leafletMod
				.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
					attribution: '&copy; OpenStreetMap contributors',
					maxZoom: 19
				})
				.addTo(mapInstance);
			layerGroup = leafletMod.layerGroup().addTo(mapInstance);
		}
	}

	function renderMapLayers() {
		if (!leafletMod || !mapInstance || !layerGroup) return;
		const L = leafletMod;
		layerGroup.clearLayers();

		const boundsPoints: Array<[number, number]> = [];

		// 1. Gambar lingkaran radius lokasi resmi kantor/ruangan
		for (const loc of officialLocations) {
			if (typeof loc.latitude === 'number' && typeof loc.longitude === 'number') {
				boundsPoints.push([loc.latitude, loc.longitude]);
				L.circle([loc.latitude, loc.longitude], {
					radius: loc.radiusM || 100,
					color: '#0284c7',
					fillColor: '#38bdf8',
					fillOpacity: 0.14,
					weight: 2
				})
					.bindPopup(
						`<strong>Lokasi Resmi: ${escapeHtml(loc.name)}</strong><br/>Radius toleransi: ${loc.radiusM} m`
					)
					.addTo(layerGroup);
			}
		}

		// 2. Gambar pin titik koordinat foto bukti berdasarkan level risiko
		for (const ev of items) {
			if (ev.gpsAvailable && typeof ev.latitude === 'number' && typeof ev.longitude === 'number') {
				boundsPoints.push([ev.latitude, ev.longitude]);
				const pinColor =
					ev.riskLevel === 'SUSPICIOUS'
						? '#dc2626'
						: ev.riskLevel === 'NEEDS_REVIEW'
							? '#d97706'
							: '#059669';

				const assetLabel = ev.linkedAsset
					? `${escapeHtml(ev.linkedAsset.code)} — ${escapeHtml(ev.linkedAsset.name)}`
					: escapeHtml(ev.purpose);
				const reasonsLabel =
					ev.riskReasons.length > 0 ? escapeHtml(ev.riskReasons.join(', ')) : 'Normal';

				L.circleMarker([ev.latitude, ev.longitude], {
					radius: ev.riskLevel === 'SUSPICIOUS' ? 9 : 7,
					color: '#ffffff',
					weight: 2,
					fillColor: pinColor,
					fillOpacity: 0.92
				})
					.bindPopup(
						`<div style="font-size:12px;line-height:1.4">
							<strong>${assetLabel}</strong><br/>
							Oleh: ${escapeHtml(ev.user?.name ?? 'Pelapor QR Cepat')}<br/>
							Risiko: <strong>${escapeHtml(RiskLevelLabels[ev.riskLevel])}</strong> (${reasonsLabel})<br/>
							Akurasi: ±${Math.round(ev.accuracyM ?? 0)} m · Jarak: ${ev.distanceToLocationM !== null ? `${Math.round(ev.distanceToLocationM)} m` : '-'}<br/>
							Selisih jam: ${ev.clockSkewSec ?? 0} detik
						</div>`
					)
					.addTo(layerGroup);
			}
		}

		if (boundsPoints.length > 0) {
			mapInstance.fitBounds(boundsPoints, { padding: [32, 32], maxZoom: 16 });
		}
	}

	async function loadRiskData() {
		loading = true;
		errorMsg = '';
		try {
			const params = new URLSearchParams({ pageSize: '60' });
			if (filterRiskLevel) params.set('riskLevel', filterRiskLevel);
			if (filterReason) params.set('reason', filterReason);
			if (filterLocationId) params.set('locationId', filterLocationId);
			if (filterOnlyCoords) params.set('onlyWithCoords', 'true');
			if (filterFrom) params.set('from', filterFrom);
			if (filterTo) params.set('to', filterTo);

			const res = await fetch(`/api/v1/risk/evidences?${params.toString()}`);
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal memuat data bukti risiko.';
				return;
			}

			items = data.items ?? [];
			officialLocations = data.officialLocations ?? [];
			counts = data.counts ?? { SUSPICIOUS: 0, NEEDS_REVIEW: 0, NORMAL: 0 };

			await ensureMapInitialized();
			renderMapLayers();
		} catch {
			errorMsg = 'Terjadi kesalahan jaringan saat memuat data risiko.';
		} finally {
			loading = false;
		}
	}

	function focusOnMap(ev: RiskEvidenceRecord) {
		if (!mapInstance || typeof ev.latitude !== 'number' || typeof ev.longitude !== 'number') return;
		mapInstance.setView([ev.latitude, ev.longitude], 17);
		mapContainer?.scrollIntoView({ behavior: 'smooth', block: 'center' });
	}

	onMount(async () => {
		await ensureMapInitialized();
		await loadRiskData();
	});

	onDestroy(() => {
		if (mapInstance) {
			mapInstance.remove();
			mapInstance = null;
			layerGroup = null;
		}
	});
</script>

<div class="space-y-6">
	<div class="flex flex-wrap items-start justify-between gap-4">
		<div>
			<h1 class="text-2xl font-bold text-slate-900">Tinjau Risiko & Peta Bukti GPS</h1>
			<p class="mt-1 text-sm text-slate-600">
				Bandingkan posisi foto bukti terhadap lingkaran radius lokasi resmi, selisih jam perangkat
				vs server, dan indikator lokasi palsu (Bagian 9.2 & 13).
			</p>
		</div>
		<div class="flex flex-wrap gap-2 text-xs font-bold">
			<span class="rounded-full bg-red-100 px-3 py-1.5 text-red-800">
				Mencurigakan: {counts.SUSPICIOUS}
			</span>
			<span class="rounded-full bg-amber-100 px-3 py-1.5 text-amber-900">
				Perlu Dicek: {counts.NEEDS_REVIEW}
			</span>
			<span class="rounded-full bg-emerald-100 px-3 py-1.5 text-emerald-800">
				Normal: {counts.NORMAL}
			</span>
		</div>
	</div>

	{#if errorMsg}
		<div class="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
			{errorMsg}
		</div>
	{/if}

	<form
		onsubmit={(e) => {
			e.preventDefault();
			loadRiskData();
		}}
		class="flex flex-wrap items-end gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-xs"
	>
		<div>
			<label for="rk-lvl" class="block text-xs font-medium text-slate-600">Level Risiko</label>
			<select
				id="rk-lvl"
				bind:value={filterRiskLevel}
				class="mt-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
			>
				<option value="">Semua Level</option>
				<option value="SUSPICIOUS">Mencurigakan</option>
				<option value="NEEDS_REVIEW">Perlu Dicek</option>
				<option value="NORMAL">Normal</option>
			</select>
		</div>
		<div>
			<label for="rk-rsn" class="block text-xs font-medium text-slate-600">Alasan Sinyal</label>
			<select
				id="rk-rsn"
				bind:value={filterReason}
				class="mt-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
			>
				<option value="">Semua Alasan</option>
				{#each RISK_REASON_OPTIONS as rsn (rsn)}
					<option value={rsn}>{rsn}</option>
				{/each}
			</select>
		</div>
		<div>
			<label for="rk-loc" class="block text-xs font-medium text-slate-600">Lokasi Resmi</label>
			<select
				id="rk-loc"
				bind:value={filterLocationId}
				class="mt-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
			>
				<option value="">Semua Lokasi</option>
				{#each officialLocations as loc (loc.id)}
					<option value={loc.id}>{loc.name}</option>
				{/each}
			</select>
		</div>
		<div>
			<label for="rk-from" class="block text-xs font-medium text-slate-600">Dari Tanggal</label>
			<input
				id="rk-from"
				type="date"
				bind:value={filterFrom}
				class="mt-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
			/>
		</div>
		<div>
			<label for="rk-to" class="block text-xs font-medium text-slate-600">Sampai Tanggal</label>
			<input
				id="rk-to"
				type="date"
				bind:value={filterTo}
				class="mt-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
			/>
		</div>
		<label class="flex items-center gap-2 pb-1.5 text-xs font-medium text-slate-700">
			<input type="checkbox" bind:checked={filterOnlyCoords} class="rounded border-slate-300" />
			<span>Hanya Ber-koordinat GPS</span>
		</label>
		<button
			type="submit"
			class="rounded-lg bg-slate-900 px-4 py-1.5 text-sm font-medium text-white hover:bg-slate-800"
		>
			Terapkan Filter
		</button>
	</form>

	<!-- PETA INTERAKTIF LEAFLET + OPENSTREETMAP -->
	<div class="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
		<div
			class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-2.5 text-xs text-slate-600"
		>
			<span class="font-semibold text-slate-800">
				Peta Sebaran Bukti Foto & Lingkaran Radius Lokasi Resmi (OpenStreetMap)
			</span>
			<div class="flex items-center gap-3">
				<span class="inline-flex items-center gap-1">
					<span class="inline-block h-2.5 w-2.5 rounded-full bg-red-600"></span> Mencurigakan
				</span>
				<span class="inline-flex items-center gap-1">
					<span class="inline-block h-2.5 w-2.5 rounded-full bg-amber-600"></span> Perlu Dicek
				</span>
				<span class="inline-flex items-center gap-1">
					<span class="inline-block h-2.5 w-2.5 rounded-full bg-emerald-600"></span> Normal
				</span>
				<span class="inline-flex items-center gap-1">
					<span class="inline-block h-2.5 w-2.5 rounded-full border border-sky-600 bg-sky-200"
					></span> Radius Lokasi Resmi
				</span>
			</div>
		</div>
		<div bind:this={mapContainer} class="h-96 w-full bg-slate-100"></div>
	</div>

	<!-- DAFTAR RINCIAN BUKTI RISIKO -->
	<div class="space-y-3">
		{#if loading}
			<p class="text-sm text-slate-500">Memuat daftar bukti risiko...</p>
		{:else if items.length === 0}
			<div
				class="rounded-xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-500"
			>
				Tidak ada bukti foto yang sesuai dengan filter risiko saat ini.
			</div>
		{:else}
			{#each items as ev (ev.id)}
				<div class="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
					<div class="flex flex-wrap items-start justify-between gap-3">
						<div>
							<div class="flex flex-wrap items-center gap-2">
								<span
									class="rounded-full px-2.5 py-0.5 text-xs font-bold {ev.riskLevel === 'SUSPICIOUS'
										? 'bg-red-100 text-red-800'
										: ev.riskLevel === 'NEEDS_REVIEW'
											? 'bg-amber-100 text-amber-900'
											: 'bg-emerald-100 text-emerald-800'}"
								>
									{RiskLevelLabels[ev.riskLevel]}
								</span>
								<span
									class="rounded bg-slate-100 px-2 py-0.5 font-mono text-xs font-semibold text-slate-700"
								>
									{ev.purpose}
								</span>
								{#if ev.linkedAsset}
									<span class="font-mono text-sm font-bold text-slate-900">
										{ev.linkedAsset.code} — {ev.linkedAsset.name}
									</span>
								{/if}
								{#if ev.isMockLocation}
									<span
										class="rounded-full bg-red-700 px-2.5 py-0.5 text-[11px] font-extrabold text-white"
									>
										MOCK LOCATION TERDETEKSI
									</span>
								{/if}
							</div>
							<div class="mt-1 text-xs text-slate-600">
								Pengguna:
								{#if ev.user}
									<strong>{ev.user.name}</strong> ({ev.user.email})
								{:else}
									<strong>Pelapor QR Cepat (Tamu)</strong>
								{/if}
								· Lokasi dipilih:
								<strong>{ev.location?.name ?? '-'}</strong>
							</div>
						</div>

						<div class="flex flex-wrap gap-2">
							{#if ev.gpsAvailable && typeof ev.latitude === 'number' && typeof ev.longitude === 'number'}
								<button
									type="button"
									onclick={() => focusOnMap(ev)}
									class="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
								>
									Sorot di Peta
								</button>
							{/if}
							{#if ev.signedUrl}
								<a
									href={ev.signedUrl}
									target="_blank"
									rel="noreferrer"
									class="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
								>
									Lihat Foto Watermark
								</a>
							{:else if ev.purgedAt}
								<span
									class="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs text-slate-500"
								>
									Foto dihapus retensi (BR-18)
								</span>
							{/if}
						</div>
					</div>

					<div
						class="mt-3 grid grid-cols-1 gap-3 rounded-lg bg-slate-50 p-3 text-xs text-slate-700 md:grid-cols-3"
					>
						<div>
							<div class="font-semibold text-slate-900">Perbandingan Jam Perangkat vs Server</div>
							<div>Jam HP: {new Date(ev.takenAtDevice).toLocaleString('id-ID')}</div>
							<div>Diterima Server: {new Date(ev.receivedAtServer).toLocaleString('id-ID')}</div>
							<div>
								Selisih (Clock Skew): <strong>{ev.clockSkewSec ?? 0} dtk</strong> · Antre Offline:
								<strong>{ev.offlineDelaySec ?? 0} dtk</strong>
							</div>
						</div>
						<div>
							<div class="font-semibold text-slate-900">Koordinat & Jarak Lokasi Resmi</div>
							{#if ev.gpsAvailable && typeof ev.latitude === 'number' && typeof ev.longitude === 'number'}
								<div>
									Koordinat: {ev.latitude.toFixed(5)}, {ev.longitude.toFixed(5)} (±{Math.round(
										ev.accuracyM ?? 0
									)} m)
								</div>
								<div>
									Jarak ke lokasi resmi:
									<strong>
										{ev.distanceToLocationM !== null
											? `${Math.round(ev.distanceToLocationM)} meter`
											: '-'}
									</strong>
									{ev.location ? `(Radius: ${ev.location.radiusM} m)` : ''}
								</div>
							{:else}
								<div>GPS tidak tersedia saat pengambilan foto (BR-06).</div>
							{/if}
						</div>
						<div>
							<div class="font-semibold text-slate-900">Alasan Penilaian Risiko</div>
							{#if ev.riskReasons.length > 0}
								<div class="mt-1 flex flex-wrap gap-1">
									{#each ev.riskReasons as reason (reason)}
										<span
											class="rounded bg-amber-100 px-2 py-0.5 font-mono text-[11px] font-bold text-amber-950"
										>
											{reason}
										</span>
									{/each}
								</div>
							{:else}
								<div class="text-emerald-700">Tidak ada sinyal anomali.</div>
							{/if}
						</div>
					</div>
				</div>
			{/each}
		{/if}
	</div>
</div>
