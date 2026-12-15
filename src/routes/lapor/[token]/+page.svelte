<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import OutageBannerBar, { type ActiveOutageItem } from '$lib/components/OutageBannerBar.svelte';
	import { SupportTicketTypeLabels } from '$lib/shared/enums';
	import { computeCompressedDimensions, DEFAULT_JPEG_QUALITY } from '$lib/shared/mobile/watermark';

	type PublicTarget =
		| {
				kind: 'LOCATION';
				locationName: string;
		  }
		| {
				kind: 'ASSET';
				assetCode: string;
				assetName: string;
				assetStatus: string;
				assetStatusLabel: string;
				categoryName: string;
				locationName: string | null;
		  };

	interface CategoryOption {
		id: string;
		name: string;
		defaultType: keyof typeof SupportTicketTypeLabels;
	}

	interface CreatedTicketSummary {
		code: string;
		status: string;
		type: keyof typeof SupportTicketTypeLabels;
		categoryName: string;
		targetLabel: string;
		title: string;
		createdAt: string;
		firstRespondDueAt: string;
		resolveDueAt: string;
	}

	let target = $state<PublicTarget | null>(null);
	let categories = $state<CategoryOption[]>([]);
	let outages = $state<ActiveOutageItem[]>([]);

	let loading = $state(true);
	let notFoundError = $state('');
	let formError = $state('');

	// State form tamu
	let guestReporterName = $state('');
	let guestReporterNik = $state('');
	let guestReporterContact = $state('');
	let categoryId = $state('');
	let title = $state('');
	let description = $state('');
	let photoBlob = $state<Blob | null>(null);
	let photoPreviewUrl = $state<string | null>(null);
	let submitting = $state(false);

	let createdTicket = $state<CreatedTicketSummary | null>(null);

	async function loadQrContext() {
		loading = true;
		notFoundError = '';
		const token = (page.params.token ?? '').trim();
		try {
			const res = await fetch(`/api/v1/quick-report/${encodeURIComponent(token)}`);
			const data = await res.json();
			if (!res.ok) {
				notFoundError =
					data?.error?.message || 'Kode QR lapor cepat tidak dikenali atau sudah tidak berlaku.';
				return;
			}
			target = data.target;
			categories = data.categories ?? [];
			outages = data.outages ?? [];
			if (categories.length > 0 && !categoryId) {
				categoryId = categories[0].id;
			}
		} catch {
			notFoundError = 'Tidak dapat terhubung ke server ITAM. Periksa koneksi jaringan HP Anda.';
		} finally {
			loading = false;
		}
	}

	async function handleCameraFileInput(e: Event) {
		formError = '';
		const input = e.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		if (!file) return;

		try {
			const bitmapUrl = URL.createObjectURL(file);
			const img = new Image();
			await new Promise<void>((resolve, reject) => {
				img.onload = () => resolve();
				img.onerror = () => reject(new Error('Gagal membaca gambar dari kamera.'));
				img.src = bitmapUrl;
			});
			URL.revokeObjectURL(bitmapUrl);

			const { width, height } = computeCompressedDimensions(
				img.naturalWidth || 1280,
				img.naturalHeight || 960,
				1280
			);
			const canvas = document.createElement('canvas');
			canvas.width = width;
			canvas.height = height;
			const ctx = canvas.getContext('2d');
			if (!ctx) {
				throw new Error('Gagal menyiapkan kanvas kompresi foto.');
			}
			ctx.drawImage(img, 0, 0, width, height);

			const jpegBlob = await new Promise<Blob>((resolve, reject) => {
				canvas.toBlob(
					(b) => (b ? resolve(b) : reject(new Error('Gagal mengonversi foto ke JPEG.'))),
					'image/jpeg',
					DEFAULT_JPEG_QUALITY
				);
			});

			if (jpegBlob.size > 5 * 1024 * 1024) {
				formError = 'Ukuran foto kamera melebihi batas 5 MB. Silakan ambil foto ulang.';
				return;
			}

			if (photoPreviewUrl) {
				URL.revokeObjectURL(photoPreviewUrl);
			}
			photoBlob = jpegBlob;
			photoPreviewUrl = URL.createObjectURL(jpegBlob);
		} catch {
			formError = 'Berkas foto tidak valid. Silakan ambil foto langsung menggunakan kamera HP.';
		}
	}

	function clearPhoto() {
		if (photoPreviewUrl) {
			URL.revokeObjectURL(photoPreviewUrl);
		}
		photoPreviewUrl = null;
		photoBlob = null;
	}

	async function handleSubmitReport(e: SubmitEvent) {
		e.preventDefault();
		formError = '';

		if (!guestReporterNik.trim() && !guestReporterContact.trim()) {
			formError = 'Mohon isi minimal salah satu: NIK/Divisi atau Nomor WhatsApp/Ekstensi.';
			return;
		}

		submitting = true;
		const token = (page.params.token ?? '').trim();
		try {
			const formData = new FormData();
			formData.set('guestReporterName', guestReporterName.trim());
			if (guestReporterNik.trim()) {
				formData.set('guestReporterNik', guestReporterNik.trim());
			}
			if (guestReporterContact.trim()) {
				formData.set('guestReporterContact', guestReporterContact.trim());
			}
			formData.set('categoryId', categoryId);
			formData.set('title', title.trim());
			formData.set('description', description.trim());
			if (photoBlob) {
				formData.set(
					'file',
					new File([photoBlob], 'quick-report.jpg', { type: 'image/jpeg' }),
					'quick-report.jpg'
				);
			}

			const res = await fetch(`/api/v1/quick-report/${encodeURIComponent(token)}`, {
				method: 'POST',
				body: formData
			});
			const data = await res.json();
			if (!res.ok) {
				formError = data?.error?.message || 'Gagal mengirim laporan kendala.';
				return;
			}
			createdTicket = data.ticket;
			clearPhoto();
		} catch {
			formError = 'Terjadi gangguan jaringan saat mengirim laporan. Silakan coba lagi.';
		} finally {
			submitting = false;
		}
	}

	function resetForAnotherReport() {
		createdTicket = null;
		title = '';
		description = '';
		clearPhoto();
	}

	onMount(() => {
		loadQrContext();
	});
</script>

<svelte:head>
	<title>Lapor Cepat Kendala IT — ITAM</title>
</svelte:head>

<div class="min-h-screen bg-slate-100 px-4 py-6">
	<div class="mx-auto max-w-md space-y-4">
		<!-- HEADER RINGKAS -->
		<div class="rounded-2xl bg-slate-900 p-5 text-white shadow-sm">
			<div class="text-xs font-bold uppercase tracking-wider text-slate-300">
				QR Lapor Cepat Tanpa Login
			</div>
			<h1 class="mt-0.5 text-xl font-extrabold">Bantuan & Pelaporan Kendala IT</h1>
			<p class="mt-1 text-xs text-slate-300">
				Laporkan kendala fasilitas ruangan atau perangkat IT langsung ke antrean teknisi.
			</p>
		</div>

		{#if loading}
			<div
				class="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-500"
			>
				Memeriksa titik QR...
			</div>
		{:else if notFoundError}
			<div class="space-y-3 rounded-2xl border border-red-200 bg-white p-6 text-center shadow-2xs">
				<div class="text-base font-extrabold text-red-700">Kode QR Tidak Berlaku</div>
				<p class="text-sm text-slate-600">{notFoundError}</p>
				<p class="text-xs text-slate-500">
					Bila stiker QR ruangan baru saja diganti oleh Admin IT, silakan pindai stiker QR terbaru
					atau hubungi ekstensi Helpdesk IT.
				</p>
			</div>
		{:else if target}
			<!-- BANNER GANGGUAN MASSAL AKTIF (Anti-Tiket Duplikat) -->
			{#if outages.length > 0}
				<div class="space-y-2">
					<OutageBannerBar {outages} showNoDuplicateHint={true} />
					<p class="px-1 text-[11px] font-semibold text-slate-600">
						Catatan: Jika kendala Anda berkaitan dengan pengumuman gangguan di atas, Anda tidak
						perlu lapor ulang karena tim IT sedang menanganinya.
					</p>
				</div>
			{/if}

			<!-- INFO TITIK QR RUANGAN / ASET -->
			<div class="rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
				<div class="text-xs font-semibold uppercase tracking-wide text-slate-500">
					{target.kind === 'LOCATION' ? 'Titik Ruangan / Lokasi' : 'Perangkat IT Terdaftar'}
				</div>
				{#if target.kind === 'LOCATION'}
					<div class="mt-0.5 text-lg font-extrabold text-slate-900">{target.locationName}</div>
				{:else}
					<div class="mt-0.5 flex items-center justify-between gap-2">
						<div>
							<div class="font-mono text-xs font-extrabold text-slate-600">{target.assetCode}</div>
							<div class="text-base font-extrabold text-slate-900">{target.assetName}</div>
						</div>
						<span class="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-bold text-slate-800">
							{target.assetStatusLabel}
						</span>
					</div>
					<div class="mt-1 text-xs text-slate-500">
						{target.categoryName}
						{target.locationName ? ` · Lokasi: ${target.locationName}` : ''}
					</div>
				{/if}
			</div>

			{#if createdTicket}
				<!-- LAYAR SUKSES BERISI KODE TKT -->
				<div
					class="space-y-4 rounded-2xl border-2 border-emerald-400 bg-white p-6 text-center shadow-xs"
				>
					<div
						class="mx-auto inline-block rounded-full bg-emerald-100 px-3 py-1 text-xs font-extrabold text-emerald-900"
					>
						LAPORAN TERKIRIM KE TIM IT
					</div>
					<div>
						<div class="text-xs font-semibold text-slate-500">Nomor Tiket Referensi Anda</div>
						<div class="mt-1 font-mono text-2xl font-extrabold tracking-tight text-slate-900">
							{createdTicket.code}
						</div>
					</div>
					<p class="text-xs leading-relaxed text-slate-600">
						Simpan atau tangkap layar nomor tiket <strong>{createdTicket.code}</strong> di atas. Notifikasi
						telah dikirim ke grup teknisi IT untuk segera ditindaklanjuti.
					</p>
					<div class="rounded-xl bg-slate-50 p-3 text-left text-xs text-slate-700 space-y-1">
						<div>
							<span class="text-slate-500">Titik:</span>
							<strong>{createdTicket.targetLabel}</strong>
						</div>
						<div>
							<span class="text-slate-500">Kategori:</span>
							<strong>{createdTicket.categoryName}</strong>
						</div>
						<div>
							<span class="text-slate-500">Keluhan:</span>
							<strong>{createdTicket.title}</strong>
						</div>
						<div>
							<span class="text-slate-500">Target Respon Maksimal:</span>
							<strong>{new Date(createdTicket.firstRespondDueAt).toLocaleString('id-ID')}</strong>
						</div>
					</div>
					<button
						type="button"
						onclick={resetForAnotherReport}
						class="w-full rounded-xl border border-slate-300 bg-white py-3 text-xs font-extrabold text-slate-800 active:bg-slate-50"
					>
						Kirim Laporan Lain di Titik Ini
					</button>
				</div>
			{:else}
				<!-- FORM LAPOR CEPAT -->
				<form
					class="space-y-3.5 rounded-2xl border border-slate-200 bg-white p-5 shadow-2xs"
					onsubmit={handleSubmitReport}
				>
					{#if formError}
						<div
							class="rounded-xl border border-red-200 bg-red-50 p-3 text-xs font-bold text-red-700"
						>
							{formError}
						</div>
					{/if}

					{#if categories.length === 0}
						<div
							class="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs font-semibold text-amber-900"
						>
							Kategori tiket helpdesk belum dikonfigurasi oleh Admin IT. Silakan hubungi tim IT
							secara langsung.
						</div>
					{:else}
						<div>
							<label for="qr-name" class="block text-xs font-bold text-slate-800">
								Nama Pelapor *
							</label>
							<input
								id="qr-name"
								type="text"
								required
								minlength="2"
								bind:value={guestReporterName}
								placeholder="Mis. Budi Santoso"
								class="mt-1 w-full rounded-xl border border-slate-300 px-3.5 py-3 text-sm"
							/>
						</div>

						<div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
							<div>
								<label for="qr-nik" class="block text-xs font-bold text-slate-800">
									NIK / Divisi
								</label>
								<input
									id="qr-nik"
									type="text"
									bind:value={guestReporterNik}
									placeholder="Mis. HRD / EMP-104"
									class="mt-1 w-full rounded-xl border border-slate-300 px-3.5 py-3 text-sm"
								/>
							</div>

							<div>
								<label for="qr-contact" class="block text-xs font-bold text-slate-800">
									No. WhatsApp / Ext Telepon
								</label>
								<input
									id="qr-contact"
									type="text"
									bind:value={guestReporterContact}
									placeholder="Mis. 0812xxxx / Ext 204"
									class="mt-1 w-full rounded-xl border border-slate-300 px-3.5 py-3 text-sm"
								/>
							</div>
						</div>
						<p class="-mt-1 text-[11px] text-slate-500">
							* Isi minimal salah satu: NIK/Divisi atau No. WhatsApp/Ext agar teknisi dapat
							menghubungi Anda.
						</p>

						<div>
							<label for="qr-cat" class="block text-xs font-bold text-slate-800">
								Kategori Kendala *
							</label>
							<select
								id="qr-cat"
								required
								bind:value={categoryId}
								class="mt-1 w-full rounded-xl border border-slate-300 px-3.5 py-3 text-sm"
							>
								{#each categories as c (c.id)}
									<option value={c.id}>{c.name}</option>
								{/each}
							</select>
						</div>

						<div>
							<label for="qr-title" class="block text-xs font-bold text-slate-800">
								Ringkasan Kendala *
							</label>
							<input
								id="qr-title"
								type="text"
								required
								minlength="3"
								bind:value={title}
								placeholder="Mis. Proyektor tidak muncul gambar / WiFi mati"
								class="mt-1 w-full rounded-xl border border-slate-300 px-3.5 py-3 text-sm"
							/>
						</div>

						<div>
							<label for="qr-desc" class="block text-xs font-bold text-slate-800">
								Keterangan Singkat *
							</label>
							<textarea
								id="qr-desc"
								rows="3"
								required
								minlength="3"
								bind:value={description}
								placeholder="Jelaskan gejala kerusakan atau bantuan yang dibutuhkan..."
								class="mt-1 w-full rounded-xl border border-slate-300 px-3.5 py-3 text-sm"
							></textarea>
						</div>

						<!-- FOTO KAMERA OPSIONAL (JPEG MAKS 5 MB) -->
						<div class="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-3">
							<label for="qr-photo" class="block text-xs font-bold text-slate-800">
								Foto Kamera Kondisi / Pesan Error (Opsional, JPEG maks 5 MB)
							</label>
							<input
								id="qr-photo"
								type="file"
								accept="image/*"
								capture="environment"
								onchange={handleCameraFileInput}
								class="block w-full text-xs text-slate-600 file:mr-3 file:rounded-lg file:border-0 file:bg-slate-900 file:px-3 file:py-2 file:text-xs file:font-bold file:text-white"
							/>
							{#if photoPreviewUrl}
								<div class="space-y-1.5 pt-1">
									<img
										src={photoPreviewUrl}
										alt="Pratinjau foto kendala"
										class="max-h-52 w-full rounded-xl border border-slate-300 object-cover"
									/>
									<button
										type="button"
										onclick={clearPhoto}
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
							{submitting ? 'MENGIRIM LAPORAN...' : 'KIRIM LAPORAN KE TIM IT'}
						</button>
					{/if}
				</form>
			{/if}
		{/if}
	</div>
</div>
