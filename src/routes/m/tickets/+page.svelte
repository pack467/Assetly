<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { page } from '$app/state';
	import { mobileApi } from '$lib/client/api';
	import { acquireSingleGpsPosition } from '$lib/client/geolocation';
	import {
		SupportTicketPriorityLabels,
		SupportTicketStatusLabels,
		SupportTicketTypeLabels
	} from '$lib/shared/enums';
	import {
		computeCompressedDimensions,
		DEFAULT_JPEG_QUALITY,
		drawWatermarkToContext,
		findNearestLocation,
		formatFriendlyErrorMessage,
		formatWatermarkLines,
		type LocationCandidate
	} from '$lib/shared/mobile/watermark';

	interface CurrentUser {
		id: string;
		name: string;
		email: string;
		role: 'ADMIN' | 'OFFICER' | 'BORROWER';
	}

	interface TicketCategoryItem {
		id: string;
		name: string;
		defaultType: keyof typeof SupportTicketTypeLabels;
		responseSlaMinutes: number;
		resolveSlaMinutes: number;
		isActive: boolean;
	}

	interface RequesterOption {
		id: string;
		name: string;
		email: string;
		role: string;
	}

	interface MobileTicketItem {
		id: string;
		code: string;
		type: keyof typeof SupportTicketTypeLabels;
		status: keyof typeof SupportTicketStatusLabels;
		priority: number;
		title: string;
		createdAt: string;
		satisfactionRating: number | null;
		category: { id: string; name: string };
		requester: { id: string; name: string } | null;
		assignedTo: { id: string; name: string } | null;
		asset: { id: string; code: string; name: string } | null;
		location: { id: string; name: string } | null;
		sla: {
			slaState: 'OK' | 'WARNING' | 'OVERDUE';
			resolveRemainingMinutes: number;
		};
	}

	let me = $state<CurrentUser | null>(null);
	let tickets = $state<MobileTicketItem[]>([]);
	let categories = $state<TicketCategoryItem[]>([]);
	let locations = $state<LocationCandidate[]>([]);
	let requesterUsers = $state<RequesterOption[]>([]);

	let loading = $state(true);
	let errorMsg = $state('');
	let successMsg = $state('');

	// Filter antrean
	let queueMode = $state<'ALL' | 'MINE' | 'SOLVED_WAIT' | 'OVERDUE'>('ALL');
	let searchText = $state('');

	// Form buat tiket baru
	let showCreateForm = $state(false);
	let categoryId = $state('');
	let ticketType = $state<'INCIDENT' | 'SERVICE_REQUEST'>('INCIDENT');
	let priority = $state(2);
	let onBehalfRequesterId = $state('');
	let selectedLocationId = $state('');
	let prefilledAssetId = $state('');
	let prefilledAssetLabel = $state('');
	let title = $state('');
	let description = $state('');
	let submitting = $state(false);

	// GPS & Kamera opsional untuk lampiran foto kendala (EvidencePurpose.TICKET)
	let gpsAvailable = $state(false);
	let latitude = $state<number | null>(null);
	let longitude = $state<number | null>(null);
	let accuracyM = $state<number | null>(null);
	let isMockLocation = $state(false);

	let videoEl = $state<HTMLVideoElement | null>(null);
	let cameraOpen = $state(false);
	let cameraError = $state('');
	let stream: MediaStream | null = null;
	let capturedDataUrl = $state<string | null>(null);
	let capturedTakenAt = $state<string | null>(null);

	const isStaff = $derived(me?.role === 'ADMIN' || me?.role === 'OFFICER');

	function stopCameraStream() {
		if (stream) {
			for (const t of stream.getTracks()) {
				t.stop();
			}
			stream = null;
		}
		cameraOpen = false;
	}

	async function acquireGpsBackground() {
		const reading = await acquireSingleGpsPosition({
			enableHighAccuracy: true,
			timeout: 7000,
			maximumAge: 30000
		});
		if (
			reading &&
			reading.gpsAvailable &&
			reading.latitude !== null &&
			reading.longitude !== null
		) {
			gpsAvailable = true;
			latitude = reading.latitude;
			longitude = reading.longitude;
			accuracyM = reading.accuracyM;
			isMockLocation = reading.isMockLocation;
			if (!selectedLocationId && locations.length > 0) {
				const nearest = findNearestLocation(latitude, longitude, locations);
				if (nearest) {
					selectedLocationId = nearest.location.id;
				}
			}
		}
	}

	async function openTicketCamera() {
		cameraError = '';
		try {
			stopCameraStream();
			if (!navigator.mediaDevices?.getUserMedia) {
				cameraError = 'Perangkat ini tidak mendukung akses kamera langsung.';
				return;
			}
			stream = await navigator.mediaDevices.getUserMedia({
				video: { facingMode: { ideal: 'environment' } },
				audio: false
			});
			cameraOpen = true;
			setTimeout(() => {
				if (videoEl && stream) {
					videoEl.srcObject = stream;
					videoEl.play().catch(() => {});
				}
			}, 60);
		} catch {
			cameraError = 'Izin kamera ditolak atau kamera sedang digunakan aplikasi lain.';
		}
	}

	function captureTicketPhoto() {
		if (!videoEl) return;
		const srcW = videoEl.videoWidth || 1280;
		const srcH = videoEl.videoHeight || 960;
		const { width, height } = computeCompressedDimensions(srcW, srcH, 1280);

		const canvas = document.createElement('canvas');
		canvas.width = width;
		canvas.height = height;
		const ctx = canvas.getContext('2d');
		if (!ctx) return;

		ctx.drawImage(videoEl, 0, 0, width, height);

		const now = new Date();
		const locName =
			locations.find((l) => l.id === selectedLocationId)?.name ?? 'Lokasi belum dipilih';

		const lines = formatWatermarkLines({
			actionLabel: 'TIKET HELPDESK',
			assetName: prefilledAssetLabel || title.trim() || 'Kendala IT',
			assetCode: prefilledAssetLabel ? prefilledAssetLabel.split(' ')[0] : 'HELPDESK',
			userName: me?.name || 'Pengguna',
			takenAt: now,
			gpsAvailable,
			latitude,
			longitude,
			accuracyM,
			locationName: locName
		});

		drawWatermarkToContext(ctx, width, height, lines);
		capturedDataUrl = canvas.toDataURL('image/jpeg', DEFAULT_JPEG_QUALITY);
		capturedTakenAt = now.toISOString();
		stopCameraStream();
	}

	async function uploadTicketEvidencePhoto(): Promise<string> {
		if (!capturedDataUrl || !capturedTakenAt) {
			throw new Error('Foto belum diambil.');
		}
		const cleanedBase64 = capturedDataUrl.trim().replace(/^data:[^;]+;base64,/i, '');
		const binaryStr = atob(cleanedBase64);
		const photoBytes = new Uint8Array(binaryStr.length);
		for (let i = 0; i < binaryStr.length; i++) {
			photoBytes[i] = binaryStr.charCodeAt(i);
		}

		const formData = new FormData();
		const blob = new File([photoBytes], 'ticket-photo.jpg', { type: 'image/jpeg' });
		formData.set('file', blob, 'ticket-photo.jpg');
		formData.set('purpose', 'TICKET');
		formData.set('captureSource', 'CAMERA');
		formData.set('takenAtDevice', capturedTakenAt);
		formData.set('uploadedAtDevice', new Date().toISOString());
		formData.set('gpsAvailable', String(gpsAvailable));
		if (gpsAvailable && latitude !== null && longitude !== null) {
			formData.set('latitude', String(latitude));
			formData.set('longitude', String(longitude));
			if (accuracyM !== null) {
				formData.set('accuracyM', String(accuracyM));
			}
		}
		formData.set('isMockLocation', String(isMockLocation));
		if (selectedLocationId) {
			formData.set('locationId', selectedLocationId);
		}

		const res = await mobileApi.post('/api/v1/evidence', formData);
		const data = await res.json();
		if (!res.ok) {
			throw new Error(formatFriendlyErrorMessage(data, 'Gagal mengunggah foto bukti kendala.'));
		}
		return data.evidence.id as string;
	}

	function onCategoryChange() {
		const found = categories.find((c) => c.id === categoryId);
		if (found) {
			ticketType = found.defaultType;
		}
	}

	async function loadMeta() {
		try {
			const [meRes, catRes, locRes] = await Promise.all([
				mobileApi.get('/api/v1/auth/me'),
				mobileApi.get('/api/v1/ticket-categories?onlyActive=true'),
				mobileApi.get('/api/v1/locations?onlyActive=true')
			]);
			if (meRes.ok) {
				const meJson = await meRes.json();
				me = meJson.user ?? null;
			}
			if (catRes.ok) {
				const catJson = await catRes.json();
				categories = catJson.items ?? [];
				requesterUsers = catJson.requesterUsers ?? [];
				if (categories.length > 0 && !categoryId) {
					categoryId = categories[0].id;
					ticketType = categories[0].defaultType;
				}
			}
			if (locRes.ok) {
				const locJson = await locRes.json();
				locations = locJson.items ?? [];
			}
		} catch {
			// Abaikan bila offline sementara
		}
	}

	async function loadTickets() {
		loading = true;
		errorMsg = '';
		try {
			const params = new URLSearchParams({ pageSize: '40' });
			if (queueMode === 'MINE' && me) {
				if (me.role === 'BORROWER') {
					params.set('requesterId', me.id);
				} else {
					params.set('assignedToId', me.id);
				}
			} else if (queueMode === 'SOLVED_WAIT') {
				params.set('status', 'SOLVED');
			} else if (queueMode === 'OVERDUE') {
				params.set('overdueSlaOnly', 'true');
			}
			if (searchText.trim()) {
				params.set('search', searchText.trim());
			}

			const res = await mobileApi.get(`/api/v1/support-tickets?${params.toString()}`);
			const data = await res.json();
			if (!res.ok) {
				errorMsg = formatFriendlyErrorMessage(data, 'Gagal memuat daftar tiket helpdesk.');
				return;
			}
			tickets = data.items ?? [];
		} catch {
			errorMsg = 'Tidak dapat memuat daftar tiket. Periksa koneksi internet HP Anda.';
		} finally {
			loading = false;
		}
	}

	async function handleCreateSubmit(e: SubmitEvent) {
		e.preventDefault();
		errorMsg = '';
		successMsg = '';

		if (!categoryId) {
			errorMsg = 'Silakan pilih kategori layanan terlebih dahulu.';
			return;
		}
		if (capturedDataUrl && !gpsAvailable && !selectedLocationId) {
			errorMsg = 'Pilih Lokasi / Ruangan terlebih dahulu karena GPS tidak terbaca (BR-06).';
			return;
		}

		submitting = true;
		try {
			let uploadedEvidenceId: string | null = null;
			if (capturedDataUrl && capturedTakenAt) {
				uploadedEvidenceId = await uploadTicketEvidencePhoto();
			}

			const isOnBehalf = Boolean(isStaff && onBehalfRequesterId && onBehalfRequesterId !== me?.id);
			const res = await mobileApi.post('/api/v1/support-tickets', {
				categoryId,
				type: ticketType,
				priority: Number(priority),
				source: isOnBehalf ? 'ON_BEHALF' : 'MOBILE_APP',
				...(isOnBehalf ? { requesterId: onBehalfRequesterId } : {}),
				...(prefilledAssetId ? { assetId: prefilledAssetId } : {}),
				...(selectedLocationId ? { locationId: selectedLocationId } : {}),
				...(uploadedEvidenceId ? { evidenceIds: [uploadedEvidenceId] } : {}),
				title: title.trim(),
				description: description.trim()
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = formatFriendlyErrorMessage(data, 'Gagal mengirim laporan tiket IT.');
				return;
			}

			successMsg = `Laporan ${data.ticket.code} berhasil dikirim ke tim IT!`;
			title = '';
			description = '';
			capturedDataUrl = null;
			capturedTakenAt = null;
			showCreateForm = false;
			await loadTickets();
		} catch (err) {
			errorMsg =
				err instanceof Error && err.message
					? err.message
					: 'Gagal mengirim tiket. Pastikan HP terhubung ke jaringan.';
		} finally {
			submitting = false;
		}
	}

	function slaBadgeClass(state: 'OK' | 'WARNING' | 'OVERDUE'): string {
		if (state === 'OVERDUE') return 'bg-red-100 text-red-800';
		if (state === 'WARNING') return 'bg-amber-100 text-amber-900';
		return 'bg-emerald-100 text-emerald-800';
	}

	onMount(async () => {
		const qAssetId = page.url.searchParams.get('assetId') ?? '';
		const qAssetCode = page.url.searchParams.get('assetCode') ?? '';
		const qAssetName = page.url.searchParams.get('assetName') ?? '';
		const qLocationId = page.url.searchParams.get('locationId') ?? '';
		const qNew = page.url.searchParams.get('new') ?? '';

		if (qAssetId) {
			prefilledAssetId = qAssetId;
			prefilledAssetLabel = [qAssetCode, qAssetName].filter(Boolean).join(' — ');
			showCreateForm = true;
		}
		if (qLocationId) {
			selectedLocationId = qLocationId;
		}
		if (qNew === '1') {
			showCreateForm = true;
		}

		acquireGpsBackground();
		await loadMeta();
		await loadTickets();
	});

	onDestroy(() => {
		stopCameraStream();
	});
</script>

<div class="space-y-4">
	<div class="rounded-2xl bg-slate-900 p-5 text-white shadow-xs">
		<div class="text-xs font-semibold uppercase tracking-wider text-slate-300">
			{isStaff ? 'Meja Kerja Teknisi IT' : 'Bantuan & Layanan IT'}
		</div>
		<h1 class="mt-0.5 text-xl font-bold">
			{isStaff ? 'Antrean Tiket Helpdesk' : 'Tiket & Bantuan IT Saya'}
		</h1>
		<p class="mt-1 text-xs text-slate-300">
			{isStaff
				? 'Tangani gangguan, catat tiket atas nama karyawan (Log on Behalf), dan pantau target SLA.'
				: 'Laporkan kerusakan perangkat / kendala jaringan atau ajukan permintaan layanan IT.'}
		</p>
		<button
			type="button"
			onclick={() => {
				showCreateForm = !showCreateForm;
				if (!showCreateForm) stopCameraStream();
			}}
			class="mt-3.5 w-full rounded-xl bg-white px-4 py-3.5 text-sm font-extrabold text-slate-900 shadow-2xs active:bg-slate-100"
		>
			{showCreateForm
				? 'TUTUP FORM LAPORAN'
				: isStaff
					? '+ BUAT TIKET / LOG ON BEHALF'
					: '+ LAPOR KENDALA / MINTA BANTUAN IT'}
		</button>
	</div>

	{#if errorMsg}
		<div class="rounded-2xl border border-red-200 bg-red-50 p-4 text-sm font-semibold text-red-700">
			{errorMsg}
		</div>
	{/if}

	{#if successMsg}
		<div
			class="rounded-2xl border border-emerald-300 bg-emerald-50 p-4 text-sm font-bold text-emerald-900"
		>
			{successMsg}
		</div>
	{/if}

	{#if showCreateForm}
		<form
			class="space-y-3.5 rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs"
			onsubmit={handleCreateSubmit}
		>
			<h2 class="text-base font-bold text-slate-900">
				{isStaff ? 'Catat Tiket Helpdesk / Log on Behalf' : 'Form Laporan Kendala & Layanan IT'}
			</h2>

			{#if prefilledAssetId}
				<div
					class="flex items-center justify-between rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs"
				>
					<div>
						<div class="text-slate-500">Barang Terkait:</div>
						<div class="font-bold text-slate-900">{prefilledAssetLabel || prefilledAssetId}</div>
					</div>
					<button
						type="button"
						onclick={() => {
							prefilledAssetId = '';
							prefilledAssetLabel = '';
						}}
						class="font-semibold text-slate-600 underline"
					>
						Lepas
					</button>
				</div>
			{/if}

			{#if isStaff && requesterUsers.length > 0}
				<div>
					<label for="m-onbehalf" class="block text-xs font-bold text-slate-700">
						Pelapor (Log on Behalf — Kosongkan bila diri sendiri)
					</label>
					<select
						id="m-onbehalf"
						bind:value={onBehalfRequesterId}
						class="mt-1 w-full rounded-xl border border-slate-300 px-3 py-3 text-sm"
					>
						<option value="">-- Atas Nama Saya Sendiri --</option>
						{#each requesterUsers as u (u.id)}
							<option value={u.id}>{u.name} ({u.email})</option>
						{/each}
					</select>
				</div>
			{/if}

			<div>
				<label for="m-tcat" class="block text-xs font-bold text-slate-700">
					Kategori Masalah / Layanan *
				</label>
				<select
					id="m-tcat"
					required
					bind:value={categoryId}
					onchange={onCategoryChange}
					class="mt-1 w-full rounded-xl border border-slate-300 px-3 py-3 text-sm"
				>
					{#each categories as c (c.id)}
						<option value={c.id}>{c.name}</option>
					{/each}
				</select>
			</div>

			<div class="grid grid-cols-2 gap-2.5">
				<div>
					<label for="m-ttype" class="block text-xs font-bold text-slate-700">Jenis</label>
					<select
						id="m-ttype"
						bind:value={ticketType}
						class="mt-1 w-full rounded-xl border border-slate-300 px-3 py-3 text-sm"
					>
						<option value="INCIDENT">{SupportTicketTypeLabels.INCIDENT}</option>
						<option value="SERVICE_REQUEST">{SupportTicketTypeLabels.SERVICE_REQUEST}</option>
					</select>
				</div>

				<div>
					<label for="m-tprio" class="block text-xs font-bold text-slate-700">Tingkat Urgensi</label
					>
					<select
						id="m-tprio"
						bind:value={priority}
						class="mt-1 w-full rounded-xl border border-slate-300 px-3 py-3 text-sm"
					>
						<option value={1}>{SupportTicketPriorityLabels[1]}</option>
						<option value={2}>{SupportTicketPriorityLabels[2]}</option>
						<option value={3}>{SupportTicketPriorityLabels[3]}</option>
					</select>
				</div>
			</div>

			<div>
				<label for="m-tloc" class="block text-xs font-bold text-slate-700">
					Lokasi / Ruangan
				</label>
				<select
					id="m-tloc"
					bind:value={selectedLocationId}
					class="mt-1 w-full rounded-xl border border-slate-300 px-3 py-3 text-sm"
				>
					<option value="">-- Pilih Lokasi / Ruangan --</option>
					{#each locations as loc (loc.id)}
						<option value={loc.id}>{loc.name}</option>
					{/each}
				</select>
			</div>

			<div>
				<label for="m-ttitle" class="block text-xs font-bold text-slate-700">
					Judul Singkat Kendala *
				</label>
				<input
					id="m-ttitle"
					type="text"
					required
					minlength="3"
					bind:value={title}
					placeholder="Mis. WiFi ruang rapat putus / Proyektor tidak tampil"
					class="mt-1 w-full rounded-xl border border-slate-300 px-3.5 py-3 text-sm"
				/>
			</div>

			<div>
				<label for="m-tdesc" class="block text-xs font-bold text-slate-700">
					Rincian Kendala / Kebutuhan *
				</label>
				<textarea
					id="m-tdesc"
					rows="3"
					required
					minlength="3"
					bind:value={description}
					placeholder="Jelaskan gejala atau pesan error yang muncul..."
					class="mt-1 w-full rounded-xl border border-slate-300 px-3.5 py-3 text-sm"
				></textarea>
			</div>

			<!-- FOTO KAMERA OPSIONAL -->
			<div class="rounded-xl border border-slate-200 bg-slate-50 p-3 space-y-2.5">
				<div class="flex items-center justify-between">
					<span class="text-xs font-bold text-slate-800">Foto Kondisi / Pesan Error (Opsional)</span
					>
					{#if !cameraOpen && !capturedDataUrl}
						<button
							type="button"
							onclick={openTicketCamera}
							class="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-bold text-white"
						>
							Buka Kamera
						</button>
					{/if}
				</div>

				{#if cameraError}
					<div class="text-xs font-semibold text-red-700">{cameraError}</div>
				{/if}

				{#if cameraOpen}
					<div class="space-y-2">
						<video bind:this={videoEl} autoplay playsinline muted class="w-full rounded-xl bg-black"
						></video>
						<div class="flex gap-2">
							<button
								type="button"
								onclick={captureTicketPhoto}
								class="flex-1 rounded-xl bg-emerald-700 py-3 text-xs font-extrabold text-white"
							>
								AMBIL FOTO BUKTI
							</button>
							<button
								type="button"
								onclick={stopCameraStream}
								class="rounded-xl border border-slate-300 bg-white px-4 py-3 text-xs font-bold text-slate-700"
							>
								Batal
							</button>
						</div>
					</div>
				{:else if capturedDataUrl}
					<div class="space-y-2">
						<img
							src={capturedDataUrl}
							alt="Pratinjau foto kendala"
							class="w-full rounded-xl border border-slate-300"
						/>
						<button
							type="button"
							onclick={() => {
								capturedDataUrl = null;
								capturedTakenAt = null;
							}}
							class="text-xs font-bold text-red-700 underline"
						>
							Hapus Foto
						</button>
					</div>
				{/if}
			</div>

			<button
				type="submit"
				disabled={submitting}
				class="w-full rounded-xl bg-slate-900 px-5 py-4 text-sm font-extrabold text-white shadow-xs active:bg-slate-800 disabled:opacity-50"
			>
				{submitting ? 'MENGIRIM TIKET...' : 'KIRIM TIKET HELPDESK'}
			</button>
		</form>
	{/if}

	<!-- TAB FILTER CEPAT -->
	<div class="space-y-2">
		<div class="grid grid-cols-4 gap-1.5">
			<button
				type="button"
				onclick={() => {
					queueMode = 'ALL';
					loadTickets();
				}}
				class="rounded-xl py-2 text-xs font-bold {queueMode === 'ALL'
					? 'bg-slate-900 text-white'
					: 'border border-slate-200 bg-white text-slate-700'}"
			>
				Semua
			</button>
			<button
				type="button"
				onclick={() => {
					queueMode = 'MINE';
					loadTickets();
				}}
				class="rounded-xl py-2 text-xs font-bold {queueMode === 'MINE'
					? 'bg-slate-900 text-white'
					: 'border border-slate-200 bg-white text-slate-700'}"
			>
				{isStaff ? 'Tugas Saya' : 'Milik Saya'}
			</button>
			<button
				type="button"
				onclick={() => {
					queueMode = 'SOLVED_WAIT';
					loadTickets();
				}}
				class="rounded-xl py-2 text-xs font-bold {queueMode === 'SOLVED_WAIT'
					? 'bg-emerald-700 text-white'
					: 'border border-slate-200 bg-white text-slate-700'}"
			>
				Konfirmasi
			</button>
			<button
				type="button"
				onclick={() => {
					queueMode = 'OVERDUE';
					loadTickets();
				}}
				class="rounded-xl py-2 text-xs font-bold {queueMode === 'OVERDUE'
					? 'bg-red-700 text-white'
					: 'border border-slate-200 bg-white text-slate-700'}"
			>
				SLA Lewat
			</button>
		</div>

		<div class="flex gap-2">
			<input
				type="text"
				bind:value={searchText}
				placeholder="Cari kode TKT atau judul kendala..."
				class="w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-sm"
			/>
			<button
				type="button"
				onclick={loadTickets}
				class="shrink-0 rounded-xl bg-slate-900 px-4 py-2.5 text-xs font-bold text-white"
			>
				Cari
			</button>
		</div>
	</div>

	<!-- DAFTAR KARTU TIKET -->
	{#if loading}
		<div
			class="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-500"
		>
			Memuat daftar tiket...
		</div>
	{:else if tickets.length === 0}
		<div class="rounded-2xl border border-slate-200 bg-white p-6 text-center">
			<div class="text-sm font-bold text-slate-800">Belum ada tiket pada tampilan ini</div>
			<p class="mt-1 text-xs text-slate-500">
				Ketuk tombol Lapor Kendala di atas bila membutuhkan bantuan tim IT.
			</p>
		</div>
	{:else}
		<div class="space-y-3">
			{#each tickets as t (t.id)}
				<a
					href={`/m/tickets/${t.id}`}
					class="block space-y-2 rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs active:bg-slate-50"
				>
					<div class="flex flex-wrap items-center justify-between gap-1.5">
						<div class="flex items-center gap-1.5">
							<span class="font-mono text-xs font-extrabold text-slate-800">{t.code}</span>
							{#if t.priority === 1}
								<span
									class="rounded-full bg-red-600 px-2 py-0.5 text-[10px] font-extrabold text-white"
								>
									URGENT
								</span>
							{/if}
						</div>
						<span
							class="rounded-full px-2.5 py-0.5 text-[11px] font-bold {slaBadgeClass(
								t.sla.slaState
							)}"
						>
							{SupportTicketStatusLabels[t.status]}
						</span>
					</div>

					<div class="text-sm font-bold text-slate-900">{t.title}</div>

					<div class="text-xs text-slate-600">
						<span>{t.category.name}</span>
						{#if t.asset}
							· <span class="font-mono font-semibold text-slate-800">{t.asset.code}</span>
						{/if}
						{#if t.location}
							· <span>{t.location.name}</span>
						{/if}
					</div>

					<div
						class="flex items-center justify-between border-t border-slate-100 pt-2 text-[11px] text-slate-500"
					>
						<span>
							PIC: <strong class="text-slate-700">{t.assignedTo?.name || 'Menunggu Teknisi'}</strong
							>
						</span>
						<span class="font-bold text-slate-800">Detail →</span>
					</div>
				</a>
			{/each}
		</div>
	{/if}
</div>
