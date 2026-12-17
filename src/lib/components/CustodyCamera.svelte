<script lang="ts">
	import { onDestroy } from 'svelte';
	import { adminRequest } from '$lib/client/cmdb';
	import {
		computeCompressedDimensions,
		DEFAULT_JPEG_QUALITY,
		drawWatermarkToContext,
		formatWatermarkLines,
		type WatermarkActionLabel
	} from '$lib/shared/mobile/watermark';

	type CustodyPhotoPurpose =
		| 'CUSTODY_ISSUE'
		| 'CUSTODY_RETURN'
		| 'CUSTODY_SERVICE_IN'
		| 'CUSTODY_SERVICE_OUT'
		| 'CUSTODY_DAMAGE';

	let {
		purpose,
		actionLabel,
		buttonLabel = 'Buka Kamera Bukti',
		asset,
		capturedEvidenceId = null,
		oncaptured
	}: {
		purpose: CustodyPhotoPurpose;
		actionLabel: WatermarkActionLabel;
		buttonLabel?: string;
		asset: { code: string; name: string };
		capturedEvidenceId?: string | null;
		oncaptured: (payload: { evidenceId: string; locationId: string | null }) => void;
	} = $props();

	let videoEl = $state<HTMLVideoElement | null>(null);
	let stream = $state<MediaStream | null>(null);
	let busy = $state(false);
	let errorMsg = $state('');
	let locationId = $state('');
	let userName = $state('Admin IT');
	let coords = $state<GeolocationCoordinates | null>(null);
	let locations = $state<Array<{ id: string; name: string }>>([]);
	let previewDataUrl = $state<string | null>(null);
	let pendingClientKey = $state<string | null>(null);
	let destroyed = false;

	const btnSecondary =
		'rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50';
	const btnPrimary =
		'rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50';

	function stopCamera() {
		if (stream) {
			for (const track of stream.getTracks()) {
				track.stop();
			}
			stream = null;
		}
	}

	onDestroy(() => {
		destroyed = true;
		stopCamera();
	});

	async function openCamera() {
		busy = true;
		errorMsg = '';
		coords = null;
		try {
			const [me, locList] = await Promise.all([
				adminRequest('auth/me'),
				adminRequest('locations?onlyActive=true')
			]);
			if (destroyed) return;
			userName = me?.user?.name || 'Admin IT';
			locations = locList?.items ?? [];
			if (!locationId && locations.length > 0) {
				locationId = locations[0].id;
			}

			const media = await navigator.mediaDevices.getUserMedia({
				video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } },
				audio: false
			});
			if (destroyed) {
				media.getTracks().forEach((t) => t.stop());
				return;
			}
			stream = media;
			setTimeout(() => {
				if (videoEl && stream) {
					videoEl.srcObject = stream;
					videoEl.play().catch(() => {});
				}
			}, 40);

			coords = await new Promise<GeolocationCoordinates | null>((resolve) => {
				if (!navigator.geolocation) return resolve(null);
				navigator.geolocation.getCurrentPosition(
					(pos) => resolve(pos.coords),
					() => resolve(null),
					{ timeout: 6000, enableHighAccuracy: true }
				);
			});
		} catch {
			stopCamera();
			errorMsg =
				'Kamera tidak dapat diakses. Pastikan izin kamera diberikan dan halaman diakses melalui HTTPS / localhost.';
		} finally {
			busy = false;
		}
	}

	async function captureAndUpload() {
		if (!videoEl) return;
		busy = true;
		errorMsg = '';
		try {
			const takenAt = new Date();
			const canvas = document.createElement('canvas');
			const { width, height } = computeCompressedDimensions(
				videoEl.videoWidth || 1280,
				videoEl.videoHeight || 720
			);
			canvas.width = width;
			canvas.height = height;
			const ctx = canvas.getContext('2d');
			if (!ctx) {
				throw new Error('Canvas 2D tidak tersedia.');
			}
			ctx.drawImage(videoEl, 0, 0, width, height);

			const selectedLoc = locations.find((l) => l.id === locationId);
			const hasGps = Boolean(coords);
			drawWatermarkToContext(
				ctx,
				width,
				height,
				formatWatermarkLines({
					actionLabel,
					assetCode: asset.code,
					assetName: asset.name,
					userName,
					takenAt,
					gpsAvailable: hasGps,
					latitude: coords?.latitude ?? null,
					longitude: coords?.longitude ?? null,
					accuracyM: coords?.accuracy ?? null,
					locationName: selectedLoc?.name ?? null
				})
			);

			const dataUrl = canvas.toDataURL('image/jpeg', DEFAULT_JPEG_QUALITY);
			const clientEvidenceKey = pendingClientKey ?? crypto.randomUUID();
			pendingClientKey = clientEvidenceKey;

			const res = await adminRequest('evidence', 'POST', {
				purpose,
				captureSource: 'CAMERA',
				clientEvidenceKey,
				takenAtDevice: takenAt.toISOString(),
				uploadedAtDevice: new Date().toISOString(),
				gpsAvailable: hasGps,
				latitude: coords?.latitude ?? null,
				longitude: coords?.longitude ?? null,
				accuracyM: coords?.accuracy ?? null,
				isMockLocation: false,
				locationId: locationId || null,
				mimeType: 'image/jpeg',
				imageBase64: dataUrl
			});

			previewDataUrl = dataUrl;
			pendingClientKey = null;
			stopCamera();
			oncaptured({
				evidenceId: res.evidence.id,
				locationId: locationId || null
			});
		} catch (e) {
			errorMsg = e instanceof Error ? e.message : 'Gagal mengunggah foto bukti.';
		} finally {
			busy = false;
		}
	}
</script>

<div class="space-y-2.5 rounded-xl border border-dashed border-slate-300 bg-white p-3.5">
	<div class="flex flex-wrap items-center justify-between gap-2">
		<div class="text-xs font-semibold text-slate-800">
			{actionLabel} · <span class="font-mono text-slate-600">{asset.code}</span>
		</div>
		{#if capturedEvidenceId}
			<span
				class="rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-bold text-emerald-800"
			>
				Foto Tersimpan
			</span>
		{/if}
	</div>

	<p class="text-[11px] text-slate-500">
		Foto diambil langsung dari kamera perangkat dengan watermark 6 baris (BR-04 &amp; BR-05). Lokasi
		hanya dibaca satu kali saat pengambilan foto.
	</p>

	{#if previewDataUrl && capturedEvidenceId && !stream}
		<img
			src={previewDataUrl}
			alt={`Pratinjau foto ${actionLabel}`}
			class="max-h-48 rounded-lg border border-slate-200 object-contain"
		/>
	{/if}

	<video
		bind:this={videoEl}
		class="max-h-64 w-full rounded-lg bg-slate-950"
		hidden={!stream}
		autoplay
		muted
		playsinline
	></video>

	{#if stream}
		<div class="space-y-2">
			<label class="block text-xs font-semibold text-slate-700">
				Lokasi Resmi {!coords ? '(Wajib dipilih karena GPS tidak tersedia — BR-06)' : '(Opsional)'}
				<select
					bind:value={locationId}
					class="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs"
				>
					<option value="">-- Pilih lokasi resmi --</option>
					{#each locations as loc (loc.id)}
						<option value={loc.id}>{loc.name}</option>
					{/each}
				</select>
			</label>
			<div class="flex flex-wrap gap-2">
				<button
					type="button"
					class={btnPrimary}
					disabled={busy || (!coords && !locationId)}
					onclick={captureAndUpload}
				>
					{busy ? 'Mengunggah...' : 'Ambil & Unggah Foto'}
				</button>
				<button type="button" class={btnSecondary} disabled={busy} onclick={stopCamera}>
					Tutup Kamera
				</button>
			</div>
		</div>
	{:else}
		<button type="button" class={btnSecondary} disabled={busy} onclick={openCamera}>
			{capturedEvidenceId ? 'Foto Ulang dengan Kamera' : buttonLabel}
		</button>
	{/if}

	{#if errorMsg}
		<p role="alert" class="text-xs font-medium text-red-700">{errorMsg}</p>
	{/if}
</div>
