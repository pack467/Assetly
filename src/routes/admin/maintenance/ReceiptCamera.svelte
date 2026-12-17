<script lang="ts">
	import { onDestroy } from 'svelte';
	import { adminRequest } from '$lib/client/cmdb';
	import {
		computeCompressedDimensions,
		drawWatermarkToContext,
		formatWatermarkLines,
		DEFAULT_JPEG_QUALITY
	} from '$lib/shared/mobile/watermark';
	let {
		asset,
		attach
	}: { asset: { name: string; code: string }; attach: (id: string) => Promise<void> } = $props();
	let video: HTMLVideoElement;
	let stream = $state<MediaStream>(),
		busy = $state(false),
		error = $state(''),
		locationId = $state(''),
		userName = '';
	let coords = $state<GeolocationCoordinates>(),
		locations = $state<{ id: string; name: string }[]>([]);
	let destroyed = false;
	const button =
		'rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50';
	function stop() {
		stream?.getTracks().forEach((t) => t.stop());
		stream = undefined;
	}
	onDestroy(() => {
		destroyed = true;
		stop();
	});
	async function open() {
		busy = true;
		error = '';
		locationId = '';
		coords = undefined;
		try {
			const [me, list] = await Promise.all([
				adminRequest('auth/me'),
				adminRequest('locations?onlyActive=true')
			]);
			if (destroyed) return;
			userName = me.user.name;
			locations = list.items;
			stream = await navigator.mediaDevices.getUserMedia({
				video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } },
				audio: false
			});
			if (destroyed) {
				stop();
				return;
			}
			video.srcObject = stream;
			coords = await new Promise<GeolocationCoordinates | undefined>((resolve) => {
				if (!navigator.geolocation) return resolve(undefined);
				navigator.geolocation.getCurrentPosition(
					(p) => resolve(p.coords),
					() => resolve(undefined),
					{ timeout: 6000, enableHighAccuracy: true }
				);
			});
		} catch {
			stop();
			error = 'Kamera tidak tersedia. Periksa izin kamera, jaringan dan koneksi HTTPS.';
		} finally {
			busy = false;
		}
	}
	async function capture() {
		busy = true;
		error = '';
		try {
			const takenAt = new Date();
			const canvas = document.createElement('canvas');
			const { width, height } = computeCompressedDimensions(video.videoWidth, video.videoHeight);
			canvas.width = width;
			canvas.height = height;
			const ctx = canvas.getContext('2d')!;
			ctx.drawImage(video, 0, 0, width, height);
			const geo = {
				gpsAvailable: !!coords,
				latitude: coords?.latitude,
				longitude: coords?.longitude,
				accuracyM: coords?.accuracy,
				locationId: locationId || null
			};
			drawWatermarkToContext(
				ctx,
				width,
				height,
				formatWatermarkLines({
					...geo,
					actionLabel: 'NOTA SERVIS',
					userName,
					assetName: asset.name,
					assetCode: asset.code,
					takenAt,
					locationName: locations.find((l) => l.id === locationId)?.name
				})
			);
			const result = await adminRequest('evidence', 'POST', {
				...geo,
				purpose: 'MAINTENANCE',
				captureSource: 'CAMERA',
				takenAtDevice: takenAt.toISOString(),
				uploadedAtDevice: new Date().toISOString(),
				mimeType: 'image/jpeg',
				imageBase64: canvas.toDataURL('image/jpeg', DEFAULT_JPEG_QUALITY)
			});
			stop();
			await attach(result.evidence.id);
		} catch (e) {
			error = e instanceof Error ? e.message : 'Unggah nota gagal.';
		} finally {
			busy = false;
		}
	}
</script>

<div class="space-y-2 rounded-lg border border-dashed border-slate-300 bg-white p-3">
	<p class="text-xs text-slate-600">
		Foto nota privat · Kamera dan lokasi digunakan untuk watermark saat pengambilan.
	</p>
	<video
		bind:this={video}
		class="max-h-72 w-full rounded-lg bg-slate-950"
		hidden={!stream}
		autoplay
		muted
		playsinline
	></video>
	{#if stream}
		{#if !coords && !busy}
			<label class="block text-xs font-semibold"
				>GPS tidak tersedia. Pilih lokasi resmi
				<select
					class="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2"
					bind:value={locationId}
					><option value="">Pilih lokasi</option>{#each locations as l (l.id)}<option value={l.id}
							>{l.name}</option
						>{/each}</select
				></label
			>
		{/if}
		<button
			type="button"
			class={button}
			disabled={busy || (!coords && !locationId)}
			onclick={capture}>Ambil dan unggah nota</button
		>
		<button type="button" class={button} onclick={stop}>Tutup kamera</button>
	{:else}<button type="button" class={button} disabled={busy} onclick={open}
			>Buka kamera nota</button
		>{/if}
	{#if error}<p role="alert" class="text-xs text-red-700">{error}</p>{/if}
</div>
