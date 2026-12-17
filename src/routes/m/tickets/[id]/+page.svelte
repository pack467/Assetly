<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { page } from '$app/state';
	import { mobileApi } from '$lib/client/api';
	import { acquireSingleGpsPosition } from '$lib/client/geolocation';
	import {
		RoleLabels,
		SupportTicketPriorityLabels,
		SupportTicketStatusLabels,
		SupportTicketTypeLabels,
		TicketTaskStatusLabels
	} from '$lib/shared/enums';
	import {
		computeCompressedDimensions,
		DEFAULT_JPEG_QUALITY,
		drawWatermarkToContext,
		formatFriendlyErrorMessage,
		formatWatermarkLines
	} from '$lib/shared/mobile/watermark';

	interface CurrentUser {
		id: string;
		name: string;
		email: string;
		role: 'ADMIN' | 'OFFICER' | 'BORROWER';
	}

	interface MobileTaskItem {
		id: string;
		title: string;
		status: keyof typeof TicketTaskStatusLabels;
		spentMinutes: number;
		assignee: { id: string; name: string } | null;
	}

	interface MobileFollowupItem {
		id: string;
		body: string;
		isPrivate: boolean;
		authorName: string | null;
		createdAt: string;
		signedUrl: string | null;
		author: { id: string; name: string; role: keyof typeof RoleLabels } | null;
	}

	interface MobileTicketDetail {
		id: string;
		code: string;
		type: keyof typeof SupportTicketTypeLabels;
		status: keyof typeof SupportTicketStatusLabels;
		priority: number;
		requesterId: string | null;
		assignedToId: string | null;
		title: string;
		description: string;
		solutionSummary: string | null;
		satisfactionRating: number | null;
		satisfactionComment: string | null;
		reopenCount: number;
		totalSpentMinutes: number;
		resolveDueAt: string;
		createdAt: string;
		category: { id: string; name: string };
		requester: { id: string; name: string } | null;
		assignedTo: { id: string; name: string } | null;
		asset: { id: string; code: string; name: string } | null;
		location: { id: string; name: string } | null;
		tasks: MobileTaskItem[];
		followups: MobileFollowupItem[];
		evidences: Array<{ id: string; signedUrl: string | null }>;
		sla: {
			slaState: 'OK' | 'WARNING' | 'OVERDUE';
			resolveRemainingMinutes: number;
		};
	}

	let me = $state<CurrentUser | null>(null);
	let ticket = $state<MobileTicketDetail | null>(null);
	let loading = $state(true);
	let errorMsg = $state('');
	let successMsg = $state('');

	// Konfirmasi Selesai + Rating 1-5 / Reopen oleh Pelapor
	let rating = $state(5);
	let ratingComment = $state('');
	let reopenReason = $state('');
	let showReopenBox = $state(false);
	let confirming = $state(false);

	// Panel Teknisi IT (Ambil / Ubah Status / Solusi)
	let techStatus = $state<keyof typeof SupportTicketStatusLabels>('IN_PROGRESS');
	let techSolution = $state('');
	let savingTech = $state(false);

	// Sub-Task Teknisi
	let newTaskTitle = $state('');
	let newTaskMinutes = $state(15);
	let addingTask = $state(false);

	// Balasan Follow-up + Foto Kamera
	let replyBody = $state('');
	let replyIsPrivate = $state(false);
	let sendingReply = $state(false);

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
	const canConfirmSolved = $derived(
		Boolean(ticket && me && ticket.status === 'SOLVED' && ticket.requesterId === me.id)
	);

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
		}
	}

	async function openFollowupCamera() {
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
			cameraError = 'Izin kamera ditolak atau sedang dipakai aplikasi lain.';
		}
	}

	function captureFollowupPhoto() {
		if (!videoEl || !ticket) return;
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
		const lines = formatWatermarkLines({
			actionLabel: 'TINDAK LANJUT TIKET',
			assetName: ticket.asset?.name || ticket.title,
			assetCode: ticket.code,
			userName: me?.name || 'Pengguna',
			takenAt: now,
			gpsAvailable,
			latitude,
			longitude,
			accuracyM,
			locationName: ticket.location?.name || 'Lokasi Tiket'
		});
		drawWatermarkToContext(ctx, width, height, lines);
		capturedDataUrl = canvas.toDataURL('image/jpeg', DEFAULT_JPEG_QUALITY);
		capturedTakenAt = now.toISOString();
		stopCameraStream();
	}

	async function uploadFollowupPhoto(): Promise<string> {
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
		const blob = new File([photoBytes], 'followup-photo.jpg', { type: 'image/jpeg' });
		formData.set('file', blob, 'followup-photo.jpg');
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
		if (ticket?.location?.id) {
			formData.set('locationId', ticket.location.id);
		}

		const res = await mobileApi.post('/api/v1/evidence', formData);
		const data = await res.json();
		if (!res.ok) {
			throw new Error(formatFriendlyErrorMessage(data, 'Gagal mengunggah foto tindak lanjut.'));
		}
		return data.evidence.id as string;
	}

	function applyTicket(t: MobileTicketDetail) {
		ticket = t;
		techStatus = t.status === 'NEW' ? 'IN_PROGRESS' : t.status;
		techSolution = t.solutionSummary ?? '';
	}

	async function loadDetail() {
		loading = true;
		errorMsg = '';
		const id = page.params.id ?? '';
		try {
			const [meRes, detRes] = await Promise.all([
				mobileApi.get('/api/v1/auth/me'),
				mobileApi.get(`/api/v1/support-tickets/${encodeURIComponent(id)}`)
			]);
			if (meRes.ok) {
				const meJson = await meRes.json();
				me = meJson.user ?? null;
			}
			const detJson = await detRes.json();
			if (!detRes.ok) {
				errorMsg = formatFriendlyErrorMessage(detJson, 'Tiket helpdesk tidak ditemukan.');
				return;
			}
			applyTicket(detJson.ticket);
		} catch {
			errorMsg = 'Tidak dapat memuat detail tiket. Periksa koneksi jaringan HP Anda.';
		} finally {
			loading = false;
		}
	}

	async function handleConfirmClose() {
		if (!ticket) return;
		errorMsg = '';
		successMsg = '';
		confirming = true;
		try {
			const res = await mobileApi.post(`/api/v1/support-tickets/${ticket.id}/confirm`, {
				action: 'CLOSE',
				satisfactionRating: rating,
				satisfactionComment: ratingComment.trim() || null
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = formatFriendlyErrorMessage(data, 'Gagal mengonfirmasi penutupan tiket.');
				return;
			}
			applyTicket(data.ticket);
			successMsg = 'Terima kasih! Tiket telah ditutup beserta penilaian kepuasan Anda.';
		} catch {
			errorMsg = 'Terjadi gangguan koneksi saat mengirim konfirmasi.';
		} finally {
			confirming = false;
		}
	}

	async function handleReopenTicket() {
		if (!ticket) return;
		errorMsg = '';
		successMsg = '';
		confirming = true;
		try {
			const res = await mobileApi.post(`/api/v1/support-tickets/${ticket.id}/confirm`, {
				action: 'REOPEN',
				reason: reopenReason.trim() || 'Kendala masih terjadi saat diuji kembali.'
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = formatFriendlyErrorMessage(data, 'Gagal membuka kembali tiket.');
				return;
			}
			showReopenBox = false;
			reopenReason = '';
			applyTicket(data.ticket);
			successMsg = 'Tiket dibuka kembali (IN_PROGRESS) dan dikembalikan ke teknisi IT.';
		} catch {
			errorMsg = 'Terjadi gangguan koneksi saat membuka kembali tiket.';
		} finally {
			confirming = false;
		}
	}

	async function handleTechnicianUpdate(e: SubmitEvent) {
		e.preventDefault();
		if (!ticket || !me) return;
		errorMsg = '';
		successMsg = '';

		if (techStatus === 'SOLVED' && techSolution.trim().length < 3) {
			errorMsg = 'Mohon isi ringkasan solusi minimal 3 karakter sebelum menandai Selesai.';
			return;
		}

		savingTech = true;
		try {
			const res = await mobileApi.patch(`/api/v1/support-tickets/${ticket.id}`, {
				assignedToId: ticket.assignedToId ?? me.id,
				status: techStatus,
				solutionSummary: techSolution.trim() || null
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = formatFriendlyErrorMessage(data, 'Gagal memperbarui status pengerjaan tiket.');
				return;
			}
			applyTicket(data.ticket);
			successMsg = 'Status pengerjaan tiket berhasil diperbarui.';
		} catch {
			errorMsg = 'Gagal menghubungi server saat memperbarui tiket.';
		} finally {
			savingTech = false;
		}
	}

	async function handleAddTask(e: SubmitEvent) {
		e.preventDefault();
		if (!ticket || !me) return;
		errorMsg = '';
		addingTask = true;
		try {
			const res = await mobileApi.post(`/api/v1/support-tickets/${ticket.id}/tasks`, {
				title: newTaskTitle.trim(),
				assigneeId: me.id,
				spentMinutes: Number(newTaskMinutes) || 0,
				sortOrder: ticket.tasks.length + 1
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = formatFriendlyErrorMessage(data, 'Gagal menambah sub-task.');
				return;
			}
			newTaskTitle = '';
			await loadDetail();
		} catch {
			errorMsg = 'Gagal menambah sub-task karena koneksi terputus.';
		} finally {
			addingTask = false;
		}
	}

	async function toggleTaskDone(tk: MobileTaskItem) {
		if (!ticket) return;
		errorMsg = '';
		try {
			const nextStatus = tk.status === 'DONE' ? 'IN_PROGRESS' : 'DONE';
			const res = await mobileApi.patch(`/api/v1/support-tickets/${ticket.id}/tasks/${tk.id}`, {
				status: nextStatus
			});
			if (res.ok) {
				await loadDetail();
			}
		} catch {
			// Abaikan kesalahan sementara
		}
	}

	async function handleSendReply(e: SubmitEvent) {
		e.preventDefault();
		if (!ticket) return;
		errorMsg = '';
		successMsg = '';

		if (capturedDataUrl && !gpsAvailable && !ticket.location?.id) {
			errorMsg =
				'Foto kamera memerlukan pembacaan GPS atau lokasi ruangan yang terdaftar pada tiket (BR-06).';
			return;
		}

		sendingReply = true;
		try {
			let uploadedEvId: string | null = null;
			if (capturedDataUrl && capturedTakenAt) {
				uploadedEvId = await uploadFollowupPhoto();
			}

			const res = await mobileApi.post(`/api/v1/support-tickets/${ticket.id}/followups`, {
				body: replyBody.trim(),
				isPrivate: isStaff ? replyIsPrivate : false,
				...(uploadedEvId ? { evidenceId: uploadedEvId } : {})
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = formatFriendlyErrorMessage(data, 'Gagal mengirim pesan tindak lanjut.');
				return;
			}
			replyBody = '';
			capturedDataUrl = null;
			capturedTakenAt = null;
			applyTicket(data.ticket);
			successMsg =
				isStaff && replyIsPrivate
					? 'Private Note internal IT tersimpan.'
					: 'Pesan tindak lanjut terkirim.';
		} catch (err) {
			errorMsg =
				err instanceof Error && err.message
					? err.message
					: 'Gagal mengirim balasan karena gangguan jaringan.';
		} finally {
			sendingReply = false;
		}
	}

	onMount(() => {
		acquireGpsBackground();
		loadDetail();
	});

	onDestroy(() => {
		stopCameraStream();
	});
</script>

<div class="space-y-4">
	<div class="flex items-center justify-between">
		<a href="/m/tickets" class="text-xs font-bold text-slate-700 underline">
			← Kembali ke Daftar Tiket
		</a>
		<button
			type="button"
			onclick={loadDetail}
			class="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700"
		>
			Muat Ulang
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

	{#if loading}
		<div
			class="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm text-slate-500"
		>
			Memuat detail tiket...
		</div>
	{:else if ticket}
		<!-- RINGKASAN UTAMA TIKET -->
		<div class="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
			<div class="flex flex-wrap items-center justify-between gap-2">
				<div class="flex items-center gap-1.5">
					<span class="font-mono text-xs font-extrabold text-slate-900">{ticket.code}</span
					>{#if isStaff}<a
							class="inline-flex rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-sm font-semibold text-blue-800"
							href={'/m/consumables?supportTicketId=' + ticket.id}>Keluarkan stok</a
						>{/if}
					{#if ticket.priority === 1}
						<span class="rounded-full bg-red-600 px-2 py-0.5 text-[10px] font-extrabold text-white">
							URGENT
						</span>
					{/if}
				</div>
				<span class="rounded-full bg-slate-900 px-2.5 py-0.5 text-xs font-bold text-white">
					{SupportTicketStatusLabels[ticket.status]}
				</span>
			</div>

			<div>
				<div class="text-xs font-semibold text-slate-500">
					{ticket.category.name} · {SupportTicketTypeLabels[ticket.type]} · Prioritas
					{SupportTicketPriorityLabels[ticket.priority]}
				</div>
				<h1 class="mt-0.5 text-lg font-bold text-slate-900">{ticket.title}</h1>
				<p class="mt-1.5 whitespace-pre-line text-sm text-slate-700">{ticket.description}</p>
			</div>

			<div class="grid grid-cols-2 gap-2 rounded-xl bg-slate-50 p-3 text-xs text-slate-700">
				<div>
					<span class="text-slate-500">PIC Teknisi:</span>
					<div class="font-bold text-slate-900">
						{ticket.assignedTo?.name || 'Menunggu Penugasan'}
					</div>
				</div>
				<div>
					<span class="text-slate-500">Batas Target SLA:</span>
					<div class="font-bold text-slate-900">
						{new Date(ticket.resolveDueAt).toLocaleString('id-ID')}
					</div>
				</div>
				{#if ticket.asset}
					<div class="col-span-2">
						<span class="text-slate-500">Barang:</span>
						<span class="font-mono font-bold text-slate-900">{ticket.asset.code}</span> —
						{ticket.asset.name}
					</div>
				{/if}
				{#if ticket.location}
					<div class="col-span-2">
						<span class="text-slate-500">Lokasi:</span>
						<strong class="text-slate-900">{ticket.location.name}</strong>
					</div>
				{/if}
			</div>

			{#if ticket.solutionSummary}
				<div
					class="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-950"
				>
					<div class="font-extrabold text-emerald-900">Solusi dari Teknisi IT:</div>
					<p class="mt-1 whitespace-pre-line">{ticket.solutionSummary}</p>
				</div>
			{/if}

			{#if ticket.satisfactionRating}
				<div class="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
					<div class="font-bold">
						Penilaian Kepuasan: {'★'.repeat(ticket.satisfactionRating)}{'☆'.repeat(
							5 - ticket.satisfactionRating
						)} ({ticket.satisfactionRating}/5)
					</div>
					{#if ticket.satisfactionComment}
						<div class="mt-0.5 italic">"{ticket.satisfactionComment}"</div>
					{/if}
				</div>
			{/if}

			{#if ticket.evidences.length > 0}
				<div class="flex flex-wrap gap-2 pt-1">
					{#each ticket.evidences as ev, idx (ev.id)}
						{#if ev.signedUrl}
							<a
								href={ev.signedUrl}
								target="_blank"
								rel="noreferrer"
								class="rounded-xl border border-slate-300 bg-slate-50 px-3 py-1.5 text-xs font-bold text-slate-800"
							>
								Foto Lampiran #{idx + 1} ↗
							</a>
						{/if}
					{/each}
				</div>
			{/if}
		</div>

		<!-- KARTU KONFIRMASI SELESAI + RATING 1-5 ATAU REOPEN OLEH PELAPOR -->
		{#if canConfirmSolved}
			<div class="space-y-3 rounded-2xl border-2 border-emerald-400 bg-emerald-50 p-4 shadow-xs">
				<div class="text-sm font-extrabold text-emerald-950">
					Teknisi menandai tiket ini Selesai — Apakah kendala sudah teratasi?
				</div>

				<div class="space-y-2 rounded-xl bg-white p-3">
					<div class="text-xs font-bold text-slate-700">Beri Rating Layanan IT (1–5 Bintang):</div>
					<div class="flex gap-1.5">
						{#each [1, 2, 3, 4, 5] as star (star)}
							<button
								type="button"
								onclick={() => (rating = star)}
								class="flex-1 rounded-xl border py-2 text-base font-extrabold {rating >= star
									? 'border-amber-400 bg-amber-100 text-amber-800'
									: 'border-slate-200 bg-slate-50 text-slate-400'}"
							>
								★ {star}
							</button>
						{/each}
					</div>
					<input
						type="text"
						bind:value={ratingComment}
						placeholder="Komentar singkat (opsional)..."
						class="w-full rounded-xl border border-slate-300 px-3 py-2.5 text-xs"
					/>
					<button
						type="button"
						disabled={confirming}
						onclick={handleConfirmClose}
						class="w-full rounded-xl bg-emerald-700 py-3.5 text-xs font-extrabold text-white active:bg-emerald-800 disabled:opacity-50"
					>
						{confirming ? 'MEMPROSES...' : 'YA, SUDAH BERES & TUTUP TIKET'}
					</button>
				</div>

				{#if !showReopenBox}
					<button
						type="button"
						onclick={() => (showReopenBox = true)}
						class="w-full rounded-xl border border-red-300 bg-white py-2.5 text-xs font-bold text-red-700"
					>
						Masih Bermasalah? Buka Kembali Tiket (Reopen)
					</button>
				{:else}
					<div class="space-y-2 rounded-xl border border-red-200 bg-white p-3">
						<textarea
							rows="2"
							bind:value={reopenReason}
							placeholder="Jelaskan apa yang masih belum berfungsi..."
							class="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs"
						></textarea>
						<div class="flex gap-2">
							<button
								type="button"
								disabled={confirming}
								onclick={handleReopenTicket}
								class="flex-1 rounded-xl bg-red-700 py-2.5 text-xs font-extrabold text-white"
							>
								KIRIM & BUKA KEMBALI
							</button>
							<button
								type="button"
								onclick={() => (showReopenBox = false)}
								class="rounded-xl border border-slate-300 px-3 py-2.5 text-xs font-bold text-slate-700"
							>
								Batal
							</button>
						</div>
					</div>
				{/if}
			</div>
		{/if}

		<!-- PANEL KERJA TEKNISI IT (OFFICER / ADMIN) -->
		{#if isStaff}
			<form
				class="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs"
				onsubmit={handleTechnicianUpdate}
			>
				<h2 class="text-sm font-extrabold text-slate-900">Panel Kerja Teknisi IT</h2>

				<div>
					<label for="mt-status" class="block text-xs font-bold text-slate-700">
						Ubah Status Pengerjaan
					</label>
					<select
						id="mt-status"
						bind:value={techStatus}
						class="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2.5 text-sm"
					>
						<option value="IN_PROGRESS">{SupportTicketStatusLabels.IN_PROGRESS}</option>
						<option value="ON_HOLD">{SupportTicketStatusLabels.ON_HOLD}</option>
						<option value="SOLVED">{SupportTicketStatusLabels.SOLVED}</option>
						<option value="CANCELLED">{SupportTicketStatusLabels.CANCELLED}</option>
					</select>
				</div>

				<div>
					<label for="mt-sol" class="block text-xs font-bold text-slate-700">
						Ringkasan Solusi (Wajib bila Selesai)
					</label>
					<textarea
						id="mt-sol"
						rows="2"
						bind:value={techSolution}
						placeholder="Tulis perbaikan yang telah dilakukan..."
						class="mt-1 w-full rounded-xl border border-slate-300 px-3 py-2 text-sm"
					></textarea>
				</div>

				<button
					type="submit"
					disabled={savingTech}
					class="w-full rounded-xl bg-slate-900 py-3 text-xs font-extrabold text-white active:bg-slate-800 disabled:opacity-50"
				>
					{savingTech ? 'MENYIMPAN...' : 'AMBIL & SIMPAN STATUS TIKET'}
				</button>
			</form>

			<!-- SUB-TASK TEKNISI -->
			<div class="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
				<div class="flex items-center justify-between">
					<h2 class="text-sm font-extrabold text-slate-900">Sub-Task & Worklog</h2>
					<span class="text-xs font-bold text-slate-600">{ticket.totalSpentMinutes} mnt</span>
				</div>

				{#if ticket.tasks.length > 0}
					<div class="space-y-2">
						{#each ticket.tasks as tk (tk.id)}
							<div
								class="flex items-center justify-between gap-2 rounded-xl border border-slate-200 p-2.5 text-xs"
							>
								<div>
									<div
										class="font-bold {tk.status === 'DONE'
											? 'line-through text-slate-400'
											: 'text-slate-900'}"
									>
										{tk.title}
									</div>
									<div class="text-slate-500">
										{TicketTaskStatusLabels[tk.status]} · {tk.spentMinutes} mnt
									</div>
								</div>
								<button
									type="button"
									onclick={() => toggleTaskDone(tk)}
									class="shrink-0 rounded-lg px-2.5 py-1.5 font-bold {tk.status === 'DONE'
										? 'border border-slate-300 bg-white text-slate-700'
										: 'bg-emerald-700 text-white'}"
								>
									{tk.status === 'DONE' ? 'Buka' : 'Selesai'}
								</button>
							</div>
						{/each}
					</div>
				{/if}

				<form class="flex gap-2" onsubmit={handleAddTask}>
					<input
						type="text"
						required
						minlength="2"
						bind:value={newTaskTitle}
						placeholder="Langkah kerja..."
						class="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs"
					/>
					<input
						type="number"
						min="0"
						bind:value={newTaskMinutes}
						aria-label="Menit"
						class="w-16 rounded-xl border border-slate-300 px-2 py-2 text-xs"
					/>
					<button
						type="submit"
						disabled={addingTask}
						class="shrink-0 rounded-xl bg-slate-900 px-3 py-2 text-xs font-bold text-white"
					>
						+ Task
					</button>
				</form>
			</div>
		{/if}

		<!-- DISKUSI FOLLOW-UP -->
		<div class="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-2xs">
			<h2 class="text-sm font-extrabold text-slate-900">Riwayat Diskusi & Tindak Lanjut</h2>

			{#if ticket.followups.length === 0}
				<div class="rounded-xl bg-slate-50 p-3 text-xs text-slate-500">
					Belum ada pesan tindak lanjut pada tiket ini.
				</div>
			{:else}
				<div class="space-y-2.5">
					{#each ticket.followups as f (f.id)}
						<div
							class="rounded-xl border p-3 text-xs {f.isPrivate
								? 'border-amber-300 bg-amber-50'
								: 'border-slate-200 bg-slate-50'}"
						>
							<div class="flex flex-wrap items-center justify-between gap-1">
								<div class="flex items-center gap-1.5">
									<strong class="text-slate-900">
										{f.author?.name || f.authorName || 'Pengguna'}
									</strong>
									{#if f.isPrivate}
										<span
											class="rounded-full bg-amber-200 px-2 py-0.5 text-[10px] font-extrabold text-amber-950"
										>
											PRIVATE NOTE
										</span>
									{/if}
								</div>
								<span class="text-[11px] text-slate-500">
									{new Date(f.createdAt).toLocaleString('id-ID')}
								</span>
							</div>
							<p class="mt-1.5 whitespace-pre-line text-slate-800">{f.body}</p>
							{#if f.signedUrl}
								<a
									href={f.signedUrl}
									target="_blank"
									rel="noreferrer"
									class="mt-2 inline-block rounded-lg border border-slate-300 bg-white px-2.5 py-1 font-bold text-slate-800"
								>
									Lihat Foto ↗
								</a>
							{/if}
						</div>
					{/each}
				</div>
			{/if}

			<form class="space-y-2.5 border-t border-slate-100 pt-3" onsubmit={handleSendReply}>
				{#if isStaff}
					<div class="grid grid-cols-2 gap-1.5">
						<button
							type="button"
							onclick={() => (replyIsPrivate = false)}
							class="rounded-xl py-2 text-xs font-bold {!replyIsPrivate
								? 'bg-slate-900 text-white'
								: 'border border-slate-300 bg-white text-slate-700'}"
						>
							Balasan Publik
						</button>
						<button
							type="button"
							onclick={() => (replyIsPrivate = true)}
							class="rounded-xl py-2 text-xs font-bold {replyIsPrivate
								? 'bg-amber-600 text-white'
								: 'border border-amber-300 bg-amber-50 text-amber-900'}"
						>
							Private Note (IT)
						</button>
					</div>
				{/if}

				<textarea
					rows="2"
					required
					bind:value={replyBody}
					placeholder={isStaff && replyIsPrivate
						? 'Catatan internal IT (rahasia, tidak terlihat pelapor)...'
						: 'Tulis pesan balasan atau informasi tambahan...'}
					class="w-full rounded-xl border px-3 py-2.5 text-sm {isStaff && replyIsPrivate
						? 'border-amber-400 bg-amber-50/40'
						: 'border-slate-300'}"
				></textarea>

				<!-- KAMERA BUKTI TINDAK LANJUT OPSIONAL -->
				{#if cameraOpen}
					<div class="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-2.5">
						<video bind:this={videoEl} autoplay playsinline muted class="w-full rounded-xl bg-black"
						></video>
						<div class="flex gap-2">
							<button
								type="button"
								onclick={captureFollowupPhoto}
								class="flex-1 rounded-xl bg-emerald-700 py-2.5 text-xs font-extrabold text-white"
							>
								AMBIL FOTO
							</button>
							<button
								type="button"
								onclick={stopCameraStream}
								class="rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-xs font-bold text-slate-700"
							>
								Batal
							</button>
						</div>
					</div>
				{:else if capturedDataUrl}
					<div class="space-y-1.5 rounded-xl border border-slate-200 bg-slate-50 p-2.5">
						<img src={capturedDataUrl} alt="Foto lampiran" class="w-full rounded-xl" />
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

				{#if cameraError}
					<div class="text-xs font-semibold text-red-700">{cameraError}</div>
				{/if}

				<div class="flex gap-2">
					{#if !cameraOpen && !capturedDataUrl}
						<button
							type="button"
							onclick={openFollowupCamera}
							class="shrink-0 rounded-xl border border-slate-300 bg-slate-50 px-3 py-3 text-xs font-bold text-slate-800"
						>
							+ Foto Kamera
						</button>
					{/if}
					<button
						type="submit"
						disabled={sendingReply}
						class="flex-1 rounded-xl py-3 text-xs font-extrabold text-white disabled:opacity-50 {isStaff &&
						replyIsPrivate
							? 'bg-amber-700'
							: 'bg-slate-900'}"
					>
						{sendingReply
							? 'MENGIRIM...'
							: isStaff && replyIsPrivate
								? 'SIMPAN PRIVATE NOTE'
								: 'KIRIM BALASAN'}
					</button>
				</div>
			</form>
		</div>
	{/if}
</div>
