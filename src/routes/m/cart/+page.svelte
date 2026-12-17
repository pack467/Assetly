<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { mobileApi } from '$lib/client/api';
	import {
		addCartItem,
		clearCart,
		enqueueCartCheckoutOperation,
		getCartItems,
		removeCartItem,
		setCartItemAccessoryCheck,
		setCartItemPhoto,
		subscribeCart,
		type BorrowCartItem
	} from '$lib/client/cart';
	import { acquireSingleGpsPosition } from '$lib/client/geolocation';
	import { findCachedAssetByCodeOrQr, getOfflineQueueStorage } from '$lib/client/offlineQueue';
	import { syncPendingOperations } from '$lib/client/syncManager';
	import { AssetStatusLabels, type AssetStatusKey } from '$lib/shared/enums';
	import {
		computeCompressedDimensions,
		DEFAULT_JPEG_QUALITY,
		drawWatermarkToContext,
		findNearestLocation,
		formatFriendlyErrorMessage,
		formatWatermarkLines,
		type LocationCandidate
	} from '$lib/shared/mobile/watermark';

	let cartItems = $state<BorrowCartItem[]>([]);
	let locations = $state<LocationCandidate[]>([]);
	let currentUserName = $state('Pengguna');
	let addCodeInput = $state('');
	let addingAsset = $state(false);

	let selectedLocationId = $state('');
	let purposeChoice = $state('Seminar');
	let purposeNote = $state('');
	let expectedReturnDate = $state('');

	let gpsLoading = $state(false);
	let gpsAvailable = $state(false);
	let latitude = $state<number | null>(null);
	let longitude = $state<number | null>(null);
	let accuracyM = $state<number | null>(null);
	let isMockLocation = $state(false);
	let gpsMessage = $state('Belum mengambil titik GPS.');

	let activeCameraAssetId = $state<string | null>(null);
	let videoEl = $state<HTMLVideoElement | null>(null);
	let cameraError = $state('');
	let stream: MediaStream | null = null;

	let submitting = $state(false);
	let errorMsg = $state('');
	let successBanner = $state('');
	let queuedBanner = $state('');
	let unsubCart: (() => void) | null = null;

	function getDefaultTomorrowIsoLocal(): string {
		const d = new Date(Date.now() + 24 * 3600 * 1000);
		const pad = (n: number) => String(n).padStart(2, '0');
		return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
	}

	function refreshCartState() {
		cartItems = getCartItems();
	}

	async function acquireGpsOnce() {
		gpsLoading = true;
		gpsMessage = 'Mengambil koordinat GPS...';

		const reading = await acquireSingleGpsPosition({
			enableHighAccuracy: true,
			timeout: 8000,
			maximumAge: 30000
		});

		gpsLoading = false;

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
			gpsMessage = `GPS Terkunci: ${latitude.toFixed(5)}, ${longitude.toFixed(5)} (±${Math.round(accuracyM ?? 0)} m)`;

			if (locations.length > 0 && !selectedLocationId) {
				const nearest = findNearestLocation(latitude, longitude, locations);
				if (nearest) {
					selectedLocationId = nearest.location.id;
				}
			}
			return;
		}

		gpsAvailable = false;
		latitude = null;
		longitude = null;
		accuracyM = null;
		isMockLocation = false;
		gpsMessage =
			'Sinyal GPS tidak terbaca / ditolak. Pekerjaan TIDAK diblokir — silakan pilih Lokasi Resmi secara manual di bawah (BR-06).';
	}

	async function loadMeta() {
		try {
			const [locRes, meRes] = await Promise.all([
				mobileApi.get('/api/v1/locations?onlyActive=true'),
				mobileApi.get('/api/v1/auth/me')
			]);

			if (meRes.ok) {
				const meData = await meRes.json();
				currentUserName = meData.user?.name || 'Pengguna';
			}

			if (locRes.ok) {
				const locData = await locRes.json();
				locations = locData.items ?? [];
				if (!selectedLocationId && locations.length > 0) {
					selectedLocationId = locations[0].id;
				}
			}
		} catch {
			try {
				const cachedUser = sessionStorage.getItem('itam_user_name_cache');
				if (cachedUser) currentUserName = cachedUser;

				const cachedLocs = sessionStorage.getItem('itam_locations_cache');
				if (cachedLocs) {
					locations = JSON.parse(cachedLocs);
					if (!selectedLocationId && locations.length > 0) {
						selectedLocationId = locations[0].id;
					}
				}
			} catch {
				// Abaikan
			}
		}
	}

	async function handleAddByCode(e: SubmitEvent) {
		e.preventDefault();
		const code = addCodeInput.trim();
		if (!code) return;
		errorMsg = '';
		addingAsset = true;

		try {
			let resolvedAsset: {
				id: string;
				code: string;
				name: string;
				status: string;
				category: { requiresApproval: boolean };
				accessories: Array<{ name: string; quantity: number }>;
			} | null = null;

			try {
				const res = await mobileApi.get(`/api/v1/assets/by-code/${encodeURIComponent(code)}`);
				const data = await res.json();
				if (!res.ok) {
					errorMsg = formatFriendlyErrorMessage(data, 'Barang tidak ditemukan.');
					return;
				}
				resolvedAsset = data.asset;
			} catch {
				const cached = findCachedAssetByCodeOrQr(code);
				if (cached) {
					resolvedAsset = cached.asset;
				}
			}

			if (!resolvedAsset) {
				errorMsg = 'Barang tidak ditemukan. Pastikan kode benar atau scan lewat menu Scan.';
				return;
			}

			if (resolvedAsset.status !== 'AVAILABLE') {
				const statusLabel =
					AssetStatusLabels[resolvedAsset.status as AssetStatusKey] ?? resolvedAsset.status;
				errorMsg = `Barang ${resolvedAsset.code} tidak tersedia untuk dipinjam (status: ${statusLabel}).`;
				return;
			}

			const added = addCartItem({
				assetId: resolvedAsset.id,
				code: resolvedAsset.code,
				name: resolvedAsset.name,
				requiresApproval: Boolean(resolvedAsset.category?.requiresApproval),
				accessories: resolvedAsset.accessories ?? []
			});

			if (!added.added && added.reason) {
				errorMsg = added.reason;
				return;
			}

			addCodeInput = '';
			refreshCartState();
		} finally {
			addingAsset = false;
		}
	}

	function stopCameraStream() {
		if (stream) {
			for (const track of stream.getTracks()) {
				track.stop();
			}
			stream = null;
		}
		activeCameraAssetId = null;
	}

	async function openCameraForItem(assetId: string) {
		stopCameraStream();
		cameraError = '';

		if (!navigator.mediaDevices?.getUserMedia) {
			cameraError =
				'Kamera tidak dapat diakses di perangkat ini. Izinkan akses kamera langsung (BR-04).';
			return;
		}

		try {
			stream = await navigator.mediaDevices.getUserMedia({
				video: {
					facingMode: { ideal: 'environment' },
					width: { ideal: 1280 },
					height: { ideal: 960 }
				},
				audio: false
			});
			activeCameraAssetId = assetId;

			setTimeout(() => {
				if (videoEl && stream) {
					videoEl.srcObject = stream;
					videoEl.play().catch(() => {});
				}
			}, 50);
		} catch {
			cameraError = 'Izin kamera belum diberikan atau kamera sedang digunakan aplikasi lain.';
		}
	}

	function captureItemPhoto(item: BorrowCartItem) {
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
		const selectedLocName =
			locations.find((l) => l.id === selectedLocationId)?.name ?? 'Lokasi belum dipilih';

		const lines = formatWatermarkLines({
			actionLabel: 'PINJAM',
			assetName: item.name,
			assetCode: item.code,
			userName: currentUserName,
			takenAt: now,
			gpsAvailable,
			latitude,
			longitude,
			accuracyM,
			locationName: selectedLocName
		});

		drawWatermarkToContext(ctx, width, height, lines);

		const dataUrl = canvas.toDataURL('image/jpeg', DEFAULT_JPEG_QUALITY);
		setCartItemPhoto(item.assetId, {
			imageBase64: dataUrl,
			takenAtDevice: now.toISOString()
		});
		stopCameraStream();
		refreshCartState();
	}

	async function handleCheckoutSubmit(e: SubmitEvent) {
		e.preventDefault();
		errorMsg = '';
		successBanner = '';
		queuedBanner = '';

		const trimmedReturnDate = expectedReturnDate.trim();
		const parsedReturnDate = trimmedReturnDate ? new Date(trimmedReturnDate) : null;
		if (!parsedReturnDate || Number.isNaN(parsedReturnDate.getTime())) {
			errorMsg = 'Tanggal rencana pengembalian wajib diisi dengan format yang benar.';
			return;
		}
		if (parsedReturnDate.getTime() <= Date.now()) {
			errorMsg = 'Tanggal rencana pengembalian harus berada di masa depan.';
			return;
		}

		submitting = true;
		try {
			const queued = await enqueueCartCheckoutOperation({
				purpose: purposeChoice,
				purposeNote: purposeNote.trim() || null,
				expectedReturnAt: parsedReturnDate.toISOString(),
				gpsAvailable,
				latitude: gpsAvailable ? latitude : null,
				longitude: gpsAvailable ? longitude : null,
				accuracyM: gpsAvailable ? accuracyM : null,
				isMockLocation,
				locationId: selectedLocationId || null
			});

			refreshCartState();
			await syncPendingOperations({ force: true });
			const latestEntry = await getOfflineQueueStorage().getById(queued.clientOpId);

			if (latestEntry?.syncState === 'ACCEPTED') {
				const loanStatus =
					(latestEntry.resultData?.status as string | undefined) ??
					(latestEntry.resultData?.loan as { status?: string } | undefined)?.status;
				successBanner =
					loanStatus === 'PENDING_APPROVAL'
						? 'Permintaan peminjaman keranjang berhasil dikirim dan menunggu persetujuan Admin.'
						: 'Seluruh barang dalam keranjang berhasil dipinjam dan tersinkron ke server!';
			} else if (latestEntry?.syncState === 'CONFLICT' || latestEntry?.syncState === 'REJECTED') {
				errorMsg =
					latestEntry.conflictReason ||
					latestEntry.lastError ||
					'Sebagian barang tidak dapat dipinjam karena konflik di server. Periksa menu Sinkron.';
			} else {
				queuedBanner =
					'Tersimpan di Antrean Lokal HP! Seluruh barang keranjang beserta foto masing-masing sudah aman dan akan diunggah otomatis saat sinyal kembali.';
			}
		} catch (err) {
			errorMsg = err instanceof Error ? err.message : 'Gagal menyimpan peminjaman keranjang.';
		} finally {
			submitting = false;
		}
	}

	const allPhotosComplete = $derived(
		cartItems.length > 0 && cartItems.every((item) => Boolean(item.photoBase64))
	);
	const anyRequiresApproval = $derived(cartItems.some((item) => item.requiresApproval));

	onMount(async () => {
		expectedReturnDate = getDefaultTomorrowIsoLocal();
		refreshCartState();
		unsubCart = subscribeCart(() => refreshCartState());
		acquireGpsOnce();
		await loadMeta();
	});

	onDestroy(() => {
		stopCameraStream();
		if (unsubCart) {
			unsubCart();
			unsubCart = null;
		}
	});
</script>

<div class="space-y-4">
	<div class="flex items-center justify-between">
		<a href="/m/scan" class="text-xs font-bold text-slate-700 underline"> ← Tambah via Scan QR </a>
		{#if cartItems.length > 0}
			<button
				type="button"
				onclick={() => {
					clearCart();
					refreshCartState();
				}}
				class="text-xs font-semibold text-red-700 underline"
			>
				Kosongkan Keranjang
			</button>
		{/if}
	</div>

	<div>
		<h1 class="text-xl font-bold text-slate-900">Keranjang Pinjam Multi-Barang</h1>
		<p class="mt-1 text-xs text-slate-600">
			Pinjam beberapa barang sekaligus dalam satu formulir. Setiap barang wajib memiliki foto bukti
			kamera masing-masing (BR-04).
		</p>
	</div>

	{#if errorMsg}
		<div class="rounded-2xl border border-red-200 bg-red-50 p-4 text-sm font-medium text-red-700">
			{errorMsg}
		</div>
	{/if}

	{#if successBanner}
		<div
			class="rounded-2xl border border-emerald-200 bg-emerald-50 p-4 text-sm font-bold text-emerald-800"
		>
			{successBanner}
		</div>
	{/if}

	{#if queuedBanner}
		<div
			class="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-sm font-semibold text-amber-950"
		>
			<div>{queuedBanner}</div>
			<a href="/m/sync" class="mt-2 inline-block text-xs font-extrabold underline">
				Lihat Status Antrean Sinkronisasi →
			</a>
		</div>
	{/if}

	<!-- TAMBAH CEPAT VIA KODE BARANG -->
	<form
		onsubmit={handleAddByCode}
		class="flex gap-2 rounded-2xl border border-slate-200 bg-white p-3.5 shadow-2xs"
	>
		<input
			type="text"
			bind:value={addCodeInput}
			placeholder="Tambah kode (mis. AST-0001)..."
			class="w-full rounded-xl border border-slate-300 px-3.5 py-2.5 text-sm"
		/>
		<button
			type="submit"
			disabled={addingAsset}
			class="shrink-0 rounded-xl bg-slate-900 px-4 py-2.5 text-xs font-bold text-white disabled:opacity-50"
		>
			{addingAsset ? '...' : '+ Tambah'}
		</button>
	</form>

	{#if cartItems.length === 0}
		<div class="rounded-2xl border border-slate-200 bg-white p-6 text-center">
			<div class="text-sm font-bold text-slate-800">Keranjang masih kosong</div>
			<p class="mt-1 text-xs text-slate-500">
				Scan QR barang lalu tekan "+ Keranjang", atau ketik kode barang di atas.
			</p>
			<a
				href="/m/scan"
				class="mt-4 inline-block rounded-xl bg-slate-900 px-5 py-3 text-xs font-bold text-white"
			>
				Buka Kamera Scan QR
			</a>
		</div>
	{:else}
		<!-- STATUS GPS & LOKASI -->
		<div class="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
			<div class="flex items-center justify-between text-xs">
				<span class="font-bold text-slate-700">Status Lokasi GPS</span>
				<button
					type="button"
					onclick={acquireGpsOnce}
					disabled={gpsLoading}
					class="font-semibold text-slate-900 underline"
				>
					{gpsLoading ? 'Mencari...' : 'Segarkan GPS'}
				</button>
			</div>
			<div class="rounded-xl bg-slate-50 p-2.5 text-xs text-slate-700">{gpsMessage}</div>

			<div>
				<label for="cart-loc" class="block text-xs font-bold text-slate-800">
					Lokasi Resmi {!gpsAvailable ? '(Wajib dipilih karena tanpa GPS - BR-06)' : '(Opsional)'}
				</label>
				<select
					id="cart-loc"
					bind:value={selectedLocationId}
					class="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-sm"
				>
					<option value="">-- Pilih Lokasi Resmi --</option>
					{#each locations as loc (loc.id)}
						<option value={loc.id}>{loc.name}</option>
					{/each}
				</select>
			</div>
		</div>

		{#if cameraError}
			<div class="rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-700">
				{cameraError}
			</div>
		{/if}

		<!-- DAFTAR ITEM DI KERANJANG + FOTO MASING-MASING -->
		<div class="space-y-3">
			{#each cartItems as item (item.assetId)}
				<div class="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
					<div class="flex items-start justify-between gap-2">
						<div>
							<div class="font-mono text-xs font-bold text-slate-600">{item.code}</div>
							<div class="text-sm font-bold text-slate-900">{item.name}</div>
							{#if item.requiresApproval}
								<span
									class="mt-1 inline-block rounded-md bg-amber-100 px-2 py-0.5 text-[11px] font-bold text-amber-900"
								>
									Perlu Persetujuan Admin
								</span>
							{/if}
						</div>
						<button
							type="button"
							onclick={() => {
								removeCartItem(item.assetId);
								refreshCartState();
							}}
							class="text-xs font-semibold text-red-700 underline"
						>
							Hapus
						</button>
					</div>

					{#if item.accessoryChecks.length > 0}
						<div class="space-y-1.5 rounded-xl bg-slate-50 p-3">
							<div class="text-xs font-bold text-slate-700">Checklist Kelengkapan</div>
							{#each item.accessoryChecks as chk, cIdx (cIdx)}
								<label class="flex items-center gap-2.5 text-xs text-slate-800">
									<input
										type="checkbox"
										checked={chk.outOk}
										onchange={(ev) => {
											setCartItemAccessoryCheck(
												item.assetId,
												cIdx,
												(ev.currentTarget as HTMLInputElement).checked
											);
											refreshCartState();
										}}
										class="h-4 w-4 rounded border-slate-300"
									/>
									<span>{chk.name} ({chk.quantity}x)</span>
								</label>
							{/each}
						</div>
					{/if}

					{#if item.photoBase64}
						<div class="space-y-2">
							<img
								src={item.photoBase64}
								alt={`Foto bukti ${item.code}`}
								class="w-full rounded-xl border border-emerald-300"
							/>
							<button
								type="button"
								onclick={() => openCameraForItem(item.assetId)}
								class="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-800"
							>
								Foto Ulang {item.code}
							</button>
						</div>
					{:else if activeCameraAssetId === item.assetId}
						<div class="space-y-2">
							<div class="overflow-hidden rounded-xl bg-black">
								<video
									bind:this={videoEl}
									autoplay
									playsinline
									muted
									class="aspect-4/3 w-full object-cover"
								></video>
							</div>
							<button
								type="button"
								onclick={() => captureItemPhoto(item)}
								class="w-full rounded-xl bg-emerald-600 px-4 py-3.5 text-sm font-extrabold text-white"
							>
								AMBIL FOTO {item.code}
							</button>
						</div>
					{:else}
						<button
							type="button"
							onclick={() => openCameraForItem(item.assetId)}
							class="w-full rounded-xl bg-slate-900 px-4 py-3 text-xs font-bold text-white"
						>
							Ambil Foto Bukti {item.code} (Wajib)
						</button>
					{/if}
				</div>
			{/each}
		</div>

		<!-- FORM CHECKOUT KERANJANG -->
		<form
			onsubmit={handleCheckoutSubmit}
			class="space-y-4 rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs"
		>
			{#if anyRequiresApproval}
				<div class="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
					<strong>Catatan Persetujuan (BR-08):</strong> Keranjang memuat barang yang memerlukan persetujuan
					Admin, sehingga peminjaman akan masuk status Menunggu Persetujuan.
				</div>
			{/if}

			<div>
				<span class="block text-sm font-bold text-slate-800">Keperluan Peminjaman</span>
				<div class="mt-2 grid grid-cols-2 gap-2">
					{#each ['Seminar', 'Meeting', 'Pelatihan', 'Lainnya'] as opt (opt)}
						<button
							type="button"
							onclick={() => (purposeChoice = opt)}
							class="rounded-xl border px-3 py-2.5 text-xs font-bold {purposeChoice === opt
								? 'border-slate-900 bg-slate-900 text-white'
								: 'border-slate-300 bg-white text-slate-800'}"
						>
							{opt}
						</button>
					{/each}
				</div>
			</div>

			<div>
				<label for="cart-note" class="block text-xs font-bold text-slate-800">
					Keterangan Tambahan (Opsional)
				</label>
				<input
					id="cart-note"
					type="text"
					bind:value={purposeNote}
					placeholder="Mis. Paket Seminar Ruang Utama"
					class="mt-1 w-full rounded-xl border border-slate-300 px-3.5 py-2.5 text-sm"
				/>
			</div>

			<div>
				<label for="cart-ret" class="block text-xs font-bold text-slate-800">
					Rencana Tanggal & Jam Kembali
				</label>
				<input
					id="cart-ret"
					type="datetime-local"
					required
					bind:value={expectedReturnDate}
					class="mt-1 w-full rounded-xl border border-slate-300 px-3.5 py-2.5 text-sm"
				/>
			</div>

			<button
				type="submit"
				disabled={submitting || !allPhotosComplete}
				class="w-full rounded-xl bg-slate-900 px-5 py-4 text-sm font-extrabold text-white shadow-xs disabled:opacity-50"
			>
				{submitting ? 'Memproses Keranjang...' : `PINJAM ${cartItems.length} BARANG SEKARANG`}
			</button>
		</form>
	{/if}
</div>
