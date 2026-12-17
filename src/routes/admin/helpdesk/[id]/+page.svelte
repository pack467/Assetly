<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import {
		AssetStatusLabels,
		MaintenanceKindLabels,
		MaintenanceStatusLabels,
		RoleLabels,
		SupportTicketPriorityLabels,
		SupportTicketSourceLabels,
		SupportTicketStatusLabels,
		SupportTicketTypeLabels,
		TicketTaskStatusLabels,
		type AssetStatusKey
	} from '$lib/shared/enums';

	interface StaffOption {
		id: string;
		name: string;
		role: keyof typeof RoleLabels;
	}

	interface TicketTaskItem {
		id: string;
		title: string;
		status: keyof typeof TicketTaskStatusLabels;
		spentMinutes: number;
		sortOrder: number;
		completedAt: string | null;
		assignee: { id: string; name: string } | null;
	}

	interface TicketFollowupItem {
		id: string;
		body: string;
		isPrivate: boolean;
		authorName: string | null;
		createdAt: string;
		signedUrl: string | null;
		author: { id: string; name: string; role: keyof typeof RoleLabels } | null;
	}

	interface TicketEvidenceItem {
		id: string;
		signedUrl: string | null;
		createdAt: string;
	}

	interface SupportTicketDetail {
		id: string;
		code: string;
		type: keyof typeof SupportTicketTypeLabels;
		status: keyof typeof SupportTicketStatusLabels;
		source: keyof typeof SupportTicketSourceLabels;
		priority: number;
		title: string;
		description: string;
		solutionSummary: string | null;
		rootCauseNote: string | null;
		firstRespondDueAt: string;
		firstRespondedAt: string | null;
		resolveDueAt: string;
		solvedAt: string | null;
		closedAt: string | null;
		satisfactionRating: number | null;
		satisfactionComment: string | null;
		reopenCount: number;
		totalSpentMinutes: number;
		assignedToId: string | null;
		maintenanceTicketId: string | null;
		createdAt: string;
		category: {
			id: string;
			name: string;
			responseSlaMinutes: number;
			resolveSlaMinutes: number;
		};
		guestReporterName: string | null;
		guestReporterNik: string | null;
		guestReporterContact: string | null;
		requester: { id: string; name: string; email?: string } | null;
		createdBy: { id: string; name: string } | null;
		assignedTo: { id: string; name: string } | null;
		asset: {
			id: string;
			code: string;
			name: string;
			status: AssetStatusKey;
		} | null;
		location: { id: string; name: string } | null;
		maintenanceTicket: {
			id: string;
			kind: keyof typeof MaintenanceKindLabels;
			status: keyof typeof MaintenanceStatusLabels;
			handler: string | null;
			vendorName: string | null;
			expectedDoneAt: string | null;
		} | null;
		tasks: TicketTaskItem[];
		followups: TicketFollowupItem[];
		evidences: TicketEvidenceItem[];
		sla: {
			isRespondOverdue: boolean;
			isResolveOverdue: boolean;
			respondRemainingMinutes: number;
			resolveRemainingMinutes: number;
			slaState: 'OK' | 'WARNING' | 'OVERDUE';
		};
	}

	let ticket = $state<SupportTicketDetail | null>(null);
	let staffUsers = $state<StaffOption[]>([]);
	let loading = $state(true);
	let errorMsg = $state('');
	let successMsg = $state('');

	// Form Panel Kendali Teknisi
	let editStatus = $state<keyof typeof SupportTicketStatusLabels>('NEW');
	let editPriority = $state(2);
	let editAssignedToId = $state('');
	let editSolutionSummary = $state('');
	let editRootCauseNote = $state('');
	let savingTicket = $state(false);

	// Form Sub-Task Baru
	let newTaskTitle = $state('');
	let newTaskAssigneeId = $state('');
	let newTaskSpentMin = $state(0);
	let addingTask = $state(false);
	let taskMinutesDraft = $state<Record<string, number>>({});
	let savingTaskId = $state<string | null>(null);

	// Form Tautkan MaintenanceTicket
	let maintProblem = $state('');
	let creatingMaint = $state(false);

	// Form Diskusi Follow-up / Private Note
	let replyBody = $state('');
	let replyIsPrivate = $state(false);
	let sendingReply = $state(false);

	function formatMinutesLabel(min: number): string {
		const abs = Math.abs(min);
		if (abs < 60) return `${min} mnt`;
		const hours = Math.floor(abs / 60);
		const rem = abs % 60;
		const sign = min < 0 ? '-' : '';
		return rem > 0 ? `${sign}${hours}j ${rem}m` : `${sign}${hours} jam`;
	}

	function applyTicketDrafts(t: SupportTicketDetail) {
		ticket = t;
		editStatus = t.status;
		editPriority = t.priority;
		editAssignedToId = t.assignedToId ?? '';
		editSolutionSummary = t.solutionSummary ?? '';
		editRootCauseNote = t.rootCauseNote ?? '';
		if (!maintProblem) {
			maintProblem = `[${t.code}] ${t.title}`;
		}
		const drafts: Record<string, number> = {};
		for (const tk of t.tasks) {
			drafts[tk.id] = tk.spentMinutes;
		}
		taskMinutesDraft = drafts;
	}

	async function loadDetail() {
		loading = true;
		errorMsg = '';
		const id = page.params.id ?? '';
		try {
			const [detRes, catRes] = await Promise.all([
				fetch(`/api/v1/support-tickets/${encodeURIComponent(id)}`),
				fetch('/api/v1/ticket-categories')
			]);
			const detJson = await detRes.json();
			if (!detRes.ok) {
				errorMsg = detJson?.error?.message || 'Tiket helpdesk tidak ditemukan.';
				return;
			}
			applyTicketDrafts(detJson.ticket);

			if (catRes.ok) {
				const catJson = await catRes.json();
				staffUsers = catJson.staffUsers ?? [];
			}
		} catch {
			errorMsg = 'Terjadi kesalahan jaringan saat memuat detail tiket.';
		} finally {
			loading = false;
		}
	}

	async function handleSaveTicketControl(e: SubmitEvent) {
		e.preventDefault();
		if (!ticket) return;
		errorMsg = '';
		successMsg = '';

		if (editStatus === 'SOLVED' && editSolutionSummary.trim().length < 3) {
			errorMsg = 'Ringkasan solusi wajib diisi minimal 3 karakter sebelum menandai tiket Selesai.';
			return;
		}

		savingTicket = true;
		try {
			const res = await fetch(`/api/v1/support-tickets/${ticket.id}`, {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					status: editStatus,
					priority: Number(editPriority),
					assignedToId: editAssignedToId || null,
					solutionSummary: editSolutionSummary.trim() || null,
					rootCauseNote: editRootCauseNote.trim() || null
				})
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal memperbarui status tiket.';
				return;
			}
			applyTicketDrafts(data.ticket);
			successMsg = `Status & penugasan tiket ${data.ticket.code} berhasil diperbarui.`;
		} catch {
			errorMsg = 'Terjadi kesalahan jaringan saat menyimpan pembaruan tiket.';
		} finally {
			savingTicket = false;
		}
	}

	async function handleCreateLinkedMaintenance(e: SubmitEvent) {
		e.preventDefault();
		if (!ticket?.asset) return;
		errorMsg = '';
		successMsg = '';
		creatingMaint = true;
		try {
			const res = await fetch('/api/v1/maintenance-tickets', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					assetId: ticket.asset.id,
					kind: 'REPAIR',
					priority: ticket.priority,
					problem: maintProblem.trim(),
					supportTicketId: ticket.id
				})
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal membuat tiket perbaikan fisik aset.';
				return;
			}
			successMsg = `Tiket perbaikan fisik aset ${ticket.asset.code} berhasil dibuat dan ditautkan.`;
			await loadDetail();
		} catch {
			errorMsg = 'Terjadi kesalahan jaringan saat menautkan tiket perbaikan fisik.';
		} finally {
			creatingMaint = false;
		}
	}

	async function handleAddTask(e: SubmitEvent) {
		e.preventDefault();
		if (!ticket) return;
		errorMsg = '';
		successMsg = '';
		addingTask = true;
		try {
			const res = await fetch(`/api/v1/support-tickets/${ticket.id}/tasks`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					title: newTaskTitle.trim(),
					assigneeId: newTaskAssigneeId || null,
					spentMinutes: Number(newTaskSpentMin) || 0,
					sortOrder: ticket.tasks.length + 1
				})
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal menambah sub-task.';
				return;
			}
			newTaskTitle = '';
			newTaskSpentMin = 0;
			await loadDetail();
		} catch {
			errorMsg = 'Terjadi kesalahan jaringan saat menambah sub-task.';
		} finally {
			addingTask = false;
		}
	}

	async function handleUpdateTask(
		taskItem: TicketTaskItem,
		nextStatus: keyof typeof TicketTaskStatusLabels
	) {
		if (!ticket) return;
		errorMsg = '';
		savingTaskId = taskItem.id;
		try {
			const spentMinutes = Number(taskMinutesDraft[taskItem.id] ?? taskItem.spentMinutes) || 0;
			const res = await fetch(`/api/v1/support-tickets/${ticket.id}/tasks/${taskItem.id}`, {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					status: nextStatus,
					spentMinutes
				})
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal memperbarui sub-task.';
				return;
			}
			await loadDetail();
		} catch {
			errorMsg = 'Terjadi kesalahan jaringan saat memperbarui sub-task.';
		} finally {
			savingTaskId = null;
		}
	}

	async function handleSendFollowup(e: SubmitEvent) {
		e.preventDefault();
		if (!ticket) return;
		errorMsg = '';
		successMsg = '';
		sendingReply = true;
		try {
			const res = await fetch(`/api/v1/support-tickets/${ticket.id}/followups`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					body: replyBody.trim(),
					isPrivate: replyIsPrivate
				})
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal mengirim tindak lanjut.';
				return;
			}
			replyBody = '';
			applyTicketDrafts(data.ticket);
			successMsg = replyIsPrivate
				? 'Catatan internal IT (Private Note) tersimpan.'
				: 'Balasan publik terkirim ke pelapor.';
		} catch {
			errorMsg = 'Terjadi kesalahan jaringan saat mengirim balasan.';
		} finally {
			sendingReply = false;
		}
	}

	onMount(() => {
		loadDetail();
	});
</script>

<div class="space-y-6">
	<div class="flex items-center justify-between">
		<a
			href="/admin/helpdesk"
			class="text-sm font-semibold text-slate-700 underline hover:text-slate-900"
		>
			← Kembali ke Antrean Helpdesk
		</a>
		<button
			type="button"
			onclick={loadDetail}
			class="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
		>
			Muat Ulang
		</button>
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

	{#if loading}
		<div class="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
			Memuat detail tiket helpdesk...
		</div>
	{:else if ticket}
		<!-- HEADER TIKET & TARGET SLA -->
		<div class="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs">
			<div class="flex flex-wrap items-start justify-between gap-4">
				<div>
					<div class="flex flex-wrap items-center gap-2">
						<span class="font-mono text-sm font-extrabold text-slate-900">{ticket.code}</span><a
							class="inline-flex rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-sm font-semibold text-blue-800"
							href={'/admin/consumables?supportTicketId=' + ticket.id}>Jurnal sparepart</a
						>
						<span class="rounded-full bg-slate-900 px-2.5 py-0.5 text-xs font-bold text-white">
							{SupportTicketStatusLabels[ticket.status]}
						</span>
						<span
							class="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-semibold text-slate-700"
						>
							{SupportTicketTypeLabels[ticket.type]} · {ticket.category.name}
						</span>
						<span
							class="rounded-full px-2.5 py-0.5 text-xs font-bold {ticket.priority === 1
								? 'bg-red-600 text-white'
								: 'bg-slate-200 text-slate-800'}"
						>
							Prioritas: {SupportTicketPriorityLabels[ticket.priority]}
						</span>
					</div>
					<h1 class="mt-2 text-xl font-bold text-slate-900">{ticket.title}</h1>
					<p class="mt-1 whitespace-pre-line text-sm text-slate-700">{ticket.description}</p>
				</div>

				<div class="min-w-[230px] rounded-xl border border-slate-200 bg-slate-50 p-3.5 text-xs">
					<div class="font-bold text-slate-900">Indikator Target SLA</div>
					<div class="mt-1.5 flex items-center justify-between">
						<span class="text-slate-600">Respon Pertama:</span>
						<span
							class="font-bold {ticket.sla.isRespondOverdue ? 'text-red-700' : 'text-emerald-800'}"
						>
							{ticket.firstRespondedAt
								? 'Terpenuhi'
								: formatMinutesLabel(ticket.sla.respondRemainingMinutes)}
						</span>
					</div>
					<div class="mt-1 flex items-center justify-between">
						<span class="text-slate-600">Penyelesaian:</span>
						<span
							class="font-bold {ticket.sla.isResolveOverdue ? 'text-red-700' : 'text-slate-900'}"
						>
							{formatMinutesLabel(ticket.sla.resolveRemainingMinutes)}
						</span>
					</div>
					<div class="mt-2 border-t border-slate-200 pt-1.5 text-[11px] text-slate-500">
						Batas selesai: {new Date(ticket.resolveDueAt).toLocaleString('id-ID')}
					</div>
				</div>
			</div>

			<div
				class="mt-4 grid grid-cols-1 gap-3 border-t border-slate-100 pt-4 text-xs md:grid-cols-4"
			>
				<div>
					<span class="text-slate-500">Pelapor:</span>
					<div class="font-semibold text-slate-900">
						{ticket.requester?.name || ticket.guestReporterName || 'Pelapor QR'}
					</div>
					{#if !ticket.requester && (ticket.guestReporterNik || ticket.guestReporterContact)}
						<div class="text-slate-600">
							{[ticket.guestReporterNik, ticket.guestReporterContact].filter(Boolean).join(' · ')}
						</div>
					{/if}
					<div class="text-slate-500">Sumber: {SupportTicketSourceLabels[ticket.source]}</div>
				</div>
				<div>
					<span class="text-slate-500">Aset Terkait:</span>
					{#if ticket.asset}
						<div class="font-semibold text-slate-900">
							{ticket.asset.code} — {ticket.asset.name}
						</div>
						<div class="text-slate-500">
							Status Aset: {AssetStatusLabels[ticket.asset.status]}
						</div>
					{:else}
						<div class="text-slate-500">Tidak terkait aset tertentu</div>
					{/if}
				</div>
				<div>
					<span class="text-slate-500">Lokasi / Ruangan:</span>
					<div class="font-semibold text-slate-900">{ticket.location?.name || '-'}</div>
					{#if ticket.reopenCount > 0}
						<div class="font-semibold text-amber-700">Dibuka kembali {ticket.reopenCount}x</div>
					{/if}
				</div>
				<div>
					<span class="text-slate-500">Penilaian Pelapor:</span>
					{#if ticket.satisfactionRating}
						<div class="font-bold text-amber-700">
							{'★'.repeat(ticket.satisfactionRating)}{'☆'.repeat(5 - ticket.satisfactionRating)} ({ticket.satisfactionRating}/5)
						</div>
						{#if ticket.satisfactionComment}
							<div class="italic text-slate-600">"{ticket.satisfactionComment}"</div>
						{/if}
					{:else}
						<div class="text-slate-500">Belum ada rating</div>
					{/if}
				</div>
			</div>

			{#if ticket.evidences.length > 0}
				<div class="mt-4 border-t border-slate-100 pt-3">
					<div class="text-xs font-semibold text-slate-700">Foto Bukti Lampiran Awal:</div>
					<div class="mt-1.5 flex flex-wrap gap-2">
						{#each ticket.evidences as ev, idx (ev.id)}
							{#if ev.signedUrl}
								<a
									href={ev.signedUrl}
									target="_blank"
									rel="noreferrer"
									class="rounded-lg border border-slate-300 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
								>
									Lihat Foto Bukti #{idx + 1} ↗
								</a>
							{/if}
						{/each}
					</div>
				</div>
			{/if}
		</div>

		<div class="grid grid-cols-1 gap-6 lg:grid-cols-3">
			<!-- KOLOM KIRI: DISKUSI FOLLOW-UP & SUB-TASK -->
			<div class="space-y-6 lg:col-span-2">
				<!-- CHECKLIST SUB-TASK & WORKLOG -->
				<div class="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs space-y-4">
					<div class="flex items-center justify-between">
						<div>
							<h2 class="text-base font-bold text-slate-900">
								Checklist Sub-Task & Worklog Teknisi
							</h2>
							<p class="text-xs text-slate-500">
								Total waktu pengerjaan tercatat: <strong>{ticket.totalSpentMinutes} menit</strong>
							</p>
						</div>
					</div>

					{#if ticket.tasks.length === 0}
						<div class="rounded-lg bg-slate-50 p-3 text-xs text-slate-500">
							Belum ada sub-task pengerjaan pada tiket ini.
						</div>
					{:else}
						<div class="space-y-2">
							{#each ticket.tasks as tk (tk.id)}
								<div
									class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 p-3 text-sm"
								>
									<div>
										<div
											class="font-semibold {tk.status === 'DONE'
												? 'line-through text-slate-400'
												: 'text-slate-900'}"
										>
											{tk.title}
										</div>
										<div class="text-xs text-slate-500">
											Status: <strong>{TicketTaskStatusLabels[tk.status]}</strong>
											{#if tk.assignee}
												· Pelaksana: {tk.assignee.name}
											{/if}
										</div>
									</div>

									<div class="flex items-center gap-2">
										<div class="flex items-center gap-1 text-xs">
											<input
												type="number"
												min="0"
												aria-label="Menit pengerjaan"
												bind:value={taskMinutesDraft[tk.id]}
												class="w-16 rounded border border-slate-300 px-2 py-1 text-xs"
											/>
											<span class="text-slate-500">mnt</span>
										</div>

										{#if tk.status !== 'DONE'}
											<button
												type="button"
												disabled={savingTaskId === tk.id}
												onclick={() => handleUpdateTask(tk, 'DONE')}
												class="rounded-lg bg-emerald-700 px-2.5 py-1 text-xs font-bold text-white hover:bg-emerald-800"
											>
												Selesai
											</button>
										{:else}
											<button
												type="button"
												disabled={savingTaskId === tk.id}
												onclick={() => handleUpdateTask(tk, 'IN_PROGRESS')}
												class="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700"
											>
												Buka Lagi
											</button>
										{/if}
										<button
											type="button"
											disabled={savingTaskId === tk.id}
											onclick={() => handleUpdateTask(tk, tk.status)}
											class="rounded-lg border border-slate-300 bg-slate-50 px-2.5 py-1 text-xs font-semibold text-slate-700"
										>
											Simpan Menit
										</button>
									</div>
								</div>
							{/each}
						</div>
					{/if}

					<form class="grid grid-cols-1 gap-2 pt-1 md:grid-cols-5" onsubmit={handleAddTask}>
						<input
							type="text"
							required
							minlength="2"
							bind:value={newTaskTitle}
							placeholder="Tambah langkah teknis (mis. Cek kabel LAN & switch)"
							class="rounded-lg border border-slate-300 px-3 py-2 text-sm md:col-span-2"
						/>
						<select
							bind:value={newTaskAssigneeId}
							class="rounded-lg border border-slate-300 px-2.5 py-2 text-sm"
						>
							<option value="">-- Pelaksana --</option>
							{#each staffUsers as s (s.id)}
								<option value={s.id}>{s.name}</option>
							{/each}
						</select>
						<input
							type="number"
							min="0"
							bind:value={newTaskSpentMin}
							placeholder="Menit"
							class="rounded-lg border border-slate-300 px-3 py-2 text-sm"
						/>
						<button
							type="submit"
							disabled={addingTask}
							class="rounded-lg bg-slate-900 px-3 py-2 text-xs font-bold text-white hover:bg-slate-800 disabled:opacity-50"
						>
							+ Sub-Task
						</button>
					</form>
				</div>

				<!-- TIMELINE DISKUSI FOLLOW-UP & PRIVATE NOTE -->
				<div class="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs space-y-4">
					<h2 class="text-base font-bold text-slate-900">
						Diskusi Tindak Lanjut & Catatan Internal IT
					</h2>

					{#if ticket.followups.length === 0}
						<div class="rounded-lg bg-slate-50 p-3 text-xs text-slate-500">
							Belum ada pesan tindak lanjut atau catatan internal pada tiket ini.
						</div>
					{:else}
						<div class="space-y-3">
							{#each ticket.followups as f (f.id)}
								<div
									class="rounded-xl border p-3.5 text-sm {f.isPrivate
										? 'border-amber-300 bg-amber-50/70'
										: 'border-slate-200 bg-slate-50'}"
								>
									<div class="flex flex-wrap items-center justify-between gap-2 text-xs">
										<div class="flex items-center gap-2">
											<strong class="text-slate-900">
												{f.author?.name || f.authorName || 'Pengguna'}
											</strong>
											{#if f.author}
												<span class="text-slate-500">({RoleLabels[f.author.role]})</span>
											{/if}
											{#if f.isPrivate}
												<span
													class="rounded-full bg-amber-200 px-2 py-0.5 text-[11px] font-extrabold text-amber-950"
												>
													PRIVATE NOTE (Hanya Internal IT)
												</span>
											{/if}
										</div>
										<span class="text-slate-500">
											{new Date(f.createdAt).toLocaleString('id-ID')}
										</span>
									</div>
									<p class="mt-2 whitespace-pre-line text-slate-800">{f.body}</p>
									{#if f.signedUrl}
										<div class="mt-2">
											<a
												href={f.signedUrl}
												target="_blank"
												rel="noreferrer"
												class="inline-block rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-800 hover:bg-slate-100"
											>
												Lihat Lampiran Foto ↗
											</a>
										</div>
									{/if}
								</div>
							{/each}
						</div>
					{/if}

					<form class="space-y-3 border-t border-slate-100 pt-4" onsubmit={handleSendFollowup}>
						<div class="flex flex-wrap gap-2">
							<button
								type="button"
								onclick={() => (replyIsPrivate = false)}
								class="rounded-lg px-3 py-1.5 text-xs font-bold {!replyIsPrivate
									? 'bg-slate-900 text-white'
									: 'border border-slate-300 bg-white text-slate-700'}"
							>
								Balasan Publik (Terlihat Pelapor)
							</button>
							<button
								type="button"
								onclick={() => (replyIsPrivate = true)}
								class="rounded-lg px-3 py-1.5 text-xs font-bold {replyIsPrivate
									? 'bg-amber-600 text-white'
									: 'border border-amber-300 bg-amber-50 text-amber-900'}"
							>
								Catatan Internal IT / Private Note (Rahasia)
							</button>
						</div>

						<textarea
							rows="3"
							required
							bind:value={replyBody}
							placeholder={replyIsPrivate
								? 'Tulis catatan diagnostik internal IT (tidak pernah ditampilkan kepada karyawan pelapor)...'
								: 'Tulis balasan atau perkembangan penanganan untuk pelapor...'}
							class="w-full rounded-lg border px-3 py-2 text-sm {replyIsPrivate
								? 'border-amber-400 bg-amber-50/40'
								: 'border-slate-300'}"
						></textarea>

						<div class="flex justify-end">
							<button
								type="submit"
								disabled={sendingReply}
								class="rounded-lg px-4 py-2 text-xs font-bold text-white disabled:opacity-50 {replyIsPrivate
									? 'bg-amber-700 hover:bg-amber-800'
									: 'bg-slate-900 hover:bg-slate-800'}"
							>
								{sendingReply
									? 'Mengirim...'
									: replyIsPrivate
										? 'Simpan Private Note'
										: 'Kirim Balasan Publik'}
							</button>
						</div>
					</form>
				</div>
			</div>

			<!-- KOLOM KANAN: KENDALI STATUS & TAUTAN PERBAIKAN FISIK -->
			<div class="space-y-6">
				<form
					class="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs space-y-4"
					onsubmit={handleSaveTicketControl}
				>
					<h2 class="text-base font-bold text-slate-900">Kendali Status & Penugasan</h2>

					<div>
						<label for="c-pic" class="block text-xs font-semibold text-slate-700">
							PIC Teknisi
						</label>
						<select
							id="c-pic"
							bind:value={editAssignedToId}
							class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
						>
							<option value="">-- Belum Ditugaskan --</option>
							{#each staffUsers as s (s.id)}
								<option value={s.id}>{s.name} ({RoleLabels[s.role]})</option>
							{/each}
						</select>
					</div>

					<div class="grid grid-cols-2 gap-2">
						<div>
							<label for="c-status" class="block text-xs font-semibold text-slate-700">
								Status Tiket
							</label>
							<select
								id="c-status"
								bind:value={editStatus}
								class="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 text-sm"
							>
								{#each Object.entries(SupportTicketStatusLabels) as [k, label] (k)}
									<option value={k}>{label}</option>
								{/each}
							</select>
						</div>

						<div>
							<label for="c-prio" class="block text-xs font-semibold text-slate-700">
								Prioritas
							</label>
							<select
								id="c-prio"
								bind:value={editPriority}
								class="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 text-sm"
							>
								<option value={1}>1 - {SupportTicketPriorityLabels[1]}</option>
								<option value={2}>2 - {SupportTicketPriorityLabels[2]}</option>
								<option value={3}>3 - {SupportTicketPriorityLabels[3]}</option>
							</select>
						</div>
					</div>

					<div>
						<label for="c-sol" class="block text-xs font-semibold text-slate-700">
							Ringkasan Solusi (Wajib saat Diselesaikan Teknisi)
						</label>
						<textarea
							id="c-sol"
							rows="3"
							bind:value={editSolutionSummary}
							placeholder="Jelaskan tindakan perbaikan yang sudah dilakukan..."
							class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
						></textarea>
					</div>

					<div>
						<label for="c-rc" class="block text-xs font-semibold text-slate-700">
							Catatan Akar Masalah Internal (Root Cause — Hanya IT)
						</label>
						<textarea
							id="c-rc"
							rows="2"
							bind:value={editRootCauseNote}
							placeholder="Catatan teknis internal penyebab gangguan..."
							class="mt-1 w-full rounded-lg border border-amber-300 bg-amber-50/30 px-3 py-2 text-sm"
						></textarea>
					</div>

					<button
						type="submit"
						disabled={savingTicket}
						class="w-full rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-bold text-white hover:bg-slate-800 disabled:opacity-50"
					>
						{savingTicket ? 'Menyimpan...' : 'Simpan Pembaruan Tiket'}
					</button>
				</form>

				<!-- TAUTAN TIKET PERBAIKAN FISIK ASET (M5 MaintenanceTicket) -->
				<div class="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs space-y-3">
					<h2 class="text-base font-bold text-slate-900">Perbaikan Fisik Aset (M5)</h2>

					{#if ticket.maintenanceTicket}
						<div class="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs space-y-1">
							<div class="font-bold text-slate-900">
								Tertaut ke {MaintenanceKindLabels[ticket.maintenanceTicket.kind]}
							</div>
							<div>
								Status:
								<strong>{MaintenanceStatusLabels[ticket.maintenanceTicket.status]}</strong>
							</div>
							{#if ticket.maintenanceTicket.vendorName}
								<div>Vendor: {ticket.maintenanceTicket.vendorName}</div>
							{/if}
							<div class="pt-1">
								<a
									href="/admin/maintenance"
									class="font-bold text-slate-900 underline hover:text-slate-700"
								>
									Kelola di Modul Perbaikan Aset →
								</a>
							</div>
						</div>
					{:else if ticket.asset}
						<p class="text-xs text-slate-600">
							Bila aset <strong>{ticket.asset.code}</strong> memerlukan servis fisik / vendor, buat tiket
							perbaikan aset yang langsung tertaut ke tiket helpdesk ini:
						</p>
						<form class="space-y-2" onsubmit={handleCreateLinkedMaintenance}>
							<textarea
								rows="2"
								required
								minlength="3"
								bind:value={maintProblem}
								class="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs"
							></textarea>
							<button
								type="submit"
								disabled={creatingMaint}
								class="w-full rounded-lg border border-slate-900 bg-white px-3 py-2 text-xs font-bold text-slate-900 hover:bg-slate-50 disabled:opacity-50"
							>
								{creatingMaint
									? 'Membuat Tiket Perbaikan...'
									: '+ Buat & Tautkan Tiket Perbaikan Aset'}
							</button>
						</form>
					{:else}
						<p class="text-xs text-slate-500">
							Tiket ini tidak terkait aset fisik tertentu, sehingga tidak memerlukan tiket perbaikan
							barang.
						</p>
					{/if}
				</div>
			</div>
		</div>
	{/if}
</div>
