<script lang="ts">
	import { onMount } from 'svelte';
	import {
		RoleLabels,
		SupportTicketPriorityLabels,
		SupportTicketSourceLabels,
		SupportTicketStatusLabels,
		SupportTicketTypeLabels
	} from '$lib/shared/enums';

	interface TicketCategoryItem {
		id: string;
		name: string;
		defaultType: keyof typeof SupportTicketTypeLabels;
		responseSlaMinutes: number;
		resolveSlaMinutes: number;
		isActive: boolean;
	}

	interface StaffOption {
		id: string;
		name: string;
		role: keyof typeof RoleLabels;
	}

	interface RequesterOption {
		id: string;
		name: string;
		email: string;
		role: keyof typeof RoleLabels;
	}

	interface AssetOption {
		id: string;
		code: string;
		name: string;
		status: string;
	}

	interface LocationOption {
		id: string;
		name: string;
	}

	interface SupportTicketRow {
		id: string;
		code: string;
		type: keyof typeof SupportTicketTypeLabels;
		status: keyof typeof SupportTicketStatusLabels;
		source: keyof typeof SupportTicketSourceLabels;
		priority: number;
		title: string;
		description: string;
		firstRespondDueAt: string;
		firstRespondedAt: string | null;
		resolveDueAt: string;
		solvedAt: string | null;
		closedAt: string | null;
		satisfactionRating: number | null;
		reopenCount: number;
		totalSpentMinutes: number;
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
		assignedTo: { id: string; name: string } | null;
		asset: { id: string; code: string; name: string } | null;
		location: { id: string; name: string } | null;
		sla: {
			isRespondOverdue: boolean;
			isResolveOverdue: boolean;
			respondRemainingMinutes: number;
			resolveRemainingMinutes: number;
			slaState: 'OK' | 'WARNING' | 'OVERDUE';
		};
	}

	let tickets = $state<SupportTicketRow[]>([]);
	let categories = $state<TicketCategoryItem[]>([]);
	let staffUsers = $state<StaffOption[]>([]);
	let requesterUsers = $state<RequesterOption[]>([]);
	let assets = $state<AssetOption[]>([]);
	let locations = $state<LocationOption[]>([]);

	let loading = $state(true);
	let errorMsg = $state('');
	let successMsg = $state('');

	// Filter antrean
	let filterStatus = $state('');
	let filterType = $state('');
	let filterPriority = $state('');
	let filterAssignedToId = $state('');
	let filterOverdueOnly = $state(false);
	let filterSearch = $state('');

	// Panel Log on Behalf / Buat Tiket
	let showCreateForm = $state(false);
	let newRequesterId = $state('');
	let newCategoryId = $state('');
	let newType = $state<'INCIDENT' | 'SERVICE_REQUEST'>('INCIDENT');
	let newPriority = $state(2);
	let newAssetId = $state('');
	let newLocationId = $state('');
	let newAssignedToId = $state('');
	let newTitle = $state('');
	let newDescription = $state('');
	let creatingTicket = $state(false);

	// Panel Kategori & Target SLA
	let showCategoryPanel = $state(false);
	let catName = $state('');
	let catDefaultType = $state<'INCIDENT' | 'SERVICE_REQUEST'>('INCIDENT');
	let catResponseMin = $state(30);
	let catResolveMin = $state(240);
	let savingCat = $state(false);

	let editCatId = $state<string | null>(null);
	let editCatName = $state('');
	let editCatDefaultType = $state<'INCIDENT' | 'SERVICE_REQUEST'>('INCIDENT');
	let editCatResponseMin = $state(30);
	let editCatResolveMin = $state(240);
	let editCatActive = $state(true);

	function formatMinutesLabel(min: number): string {
		const abs = Math.abs(min);
		if (abs < 60) return `${min} mnt`;
		const hours = Math.floor(abs / 60);
		const rem = abs % 60;
		const sign = min < 0 ? '-' : '';
		return rem > 0 ? `${sign}${hours}j ${rem}m` : `${sign}${hours} jam`;
	}

	function slaBadgeClass(state: 'OK' | 'WARNING' | 'OVERDUE'): string {
		if (state === 'OVERDUE') return 'bg-red-100 text-red-800 border-red-200';
		if (state === 'WARNING') return 'bg-amber-100 text-amber-900 border-amber-200';
		return 'bg-emerald-100 text-emerald-800 border-emerald-200';
	}

	function slaStateLabel(state: 'OK' | 'WARNING' | 'OVERDUE'): string {
		if (state === 'OVERDUE') return 'SLA Lewat';
		if (state === 'WARNING') return 'Hampir Lewat';
		return 'SLA Aman';
	}

	async function loadMeta() {
		try {
			const [catRes, assetsRes, locRes] = await Promise.all([
				fetch('/api/v1/ticket-categories'),
				fetch('/api/v1/assets?pageSize=100'),
				fetch('/api/v1/locations?onlyActive=true')
			]);
			if (catRes.ok) {
				const catJson = await catRes.json();
				categories = catJson.items ?? [];
				staffUsers = catJson.staffUsers ?? [];
				requesterUsers = catJson.requesterUsers ?? [];
				const firstActive = categories.find((c) => c.isActive);
				if (firstActive && !newCategoryId) {
					newCategoryId = firstActive.id;
					newType = firstActive.defaultType;
				}
			}
			if (assetsRes.ok) {
				const assetsJson = await assetsRes.json();
				assets = (assetsJson.items ?? []).filter((a: AssetOption) => a.status !== 'RETIRED');
			}
			if (locRes.ok) {
				const locJson = await locRes.json();
				locations = locJson.items ?? [];
			}
		} catch {
			// Abaikan kesalahan meta opsional
		}
	}

	async function loadTickets() {
		loading = true;
		errorMsg = '';
		try {
			const params = new URLSearchParams({ pageSize: '50' });
			if (filterStatus) params.set('status', filterStatus);
			if (filterType) params.set('type', filterType);
			if (filterPriority) params.set('priority', filterPriority);
			if (filterAssignedToId) params.set('assignedToId', filterAssignedToId);
			if (filterOverdueOnly) params.set('overdueSlaOnly', 'true');
			if (filterSearch.trim()) params.set('search', filterSearch.trim());

			const res = await fetch(`/api/v1/support-tickets?${params.toString()}`);
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal memuat daftar tiket helpdesk.';
				return;
			}
			tickets = data.items ?? [];
		} catch {
			errorMsg = 'Terjadi kesalahan jaringan saat memuat daftar tiket helpdesk.';
		} finally {
			loading = false;
		}
	}

	function onSelectCategoryChange() {
		const found = categories.find((c) => c.id === newCategoryId);
		if (found) {
			newType = found.defaultType;
		}
	}

	async function handleCreateTicket(e: SubmitEvent) {
		e.preventDefault();
		errorMsg = '';
		successMsg = '';
		creatingTicket = true;
		try {
			const res = await fetch('/api/v1/support-tickets', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					categoryId: newCategoryId,
					type: newType,
					priority: Number(newPriority),
					source: newRequesterId ? 'ON_BEHALF' : 'WEB_PORTAL',
					...(newRequesterId ? { requesterId: newRequesterId } : {}),
					...(newAssignedToId ? { assignedToId: newAssignedToId } : {}),
					...(newAssetId ? { assetId: newAssetId } : {}),
					...(newLocationId ? { locationId: newLocationId } : {}),
					title: newTitle.trim(),
					description: newDescription.trim()
				})
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal membuat tiket helpdesk.';
				return;
			}
			successMsg = `Tiket ${data.ticket.code} berhasil dicatat.`;
			newTitle = '';
			newDescription = '';
			newAssetId = '';
			newLocationId = '';
			showCreateForm = false;
			await loadTickets();
		} catch {
			errorMsg = 'Terjadi kesalahan jaringan saat menyimpan tiket.';
		} finally {
			creatingTicket = false;
		}
	}

	async function handleCreateCategory(e: SubmitEvent) {
		e.preventDefault();
		errorMsg = '';
		successMsg = '';
		savingCat = true;
		try {
			const res = await fetch('/api/v1/ticket-categories', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					name: catName.trim(),
					defaultType: catDefaultType,
					responseSlaMinutes: Number(catResponseMin),
					resolveSlaMinutes: Number(catResolveMin),
					isActive: true
				})
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal menambah kategori tiket.';
				return;
			}
			successMsg = `Kategori "${data.category.name}" berhasil ditambahkan.`;
			catName = '';
			await loadMeta();
		} catch {
			errorMsg = 'Terjadi kesalahan jaringan saat menambah kategori tiket.';
		} finally {
			savingCat = false;
		}
	}

	function openEditCategory(cat: TicketCategoryItem) {
		editCatId = cat.id;
		editCatName = cat.name;
		editCatDefaultType = cat.defaultType;
		editCatResponseMin = cat.responseSlaMinutes;
		editCatResolveMin = cat.resolveSlaMinutes;
		editCatActive = cat.isActive;
	}

	async function handleSaveEditCategory(e: SubmitEvent) {
		e.preventDefault();
		if (!editCatId) return;
		errorMsg = '';
		successMsg = '';
		savingCat = true;
		try {
			const res = await fetch(`/api/v1/ticket-categories/${editCatId}`, {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					name: editCatName.trim(),
					defaultType: editCatDefaultType,
					responseSlaMinutes: Number(editCatResponseMin),
					resolveSlaMinutes: Number(editCatResolveMin),
					isActive: editCatActive
				})
			});
			const data = await res.json();
			if (!res.ok) {
				errorMsg = data?.error?.message || 'Gagal memperbarui kategori SLA.';
				return;
			}
			successMsg = `Target SLA kategori "${data.category.name}" diperbarui.`;
			editCatId = null;
			await loadMeta();
		} catch {
			errorMsg = 'Terjadi kesalahan jaringan saat memperbarui kategori SLA.';
		} finally {
			savingCat = false;
		}
	}

	onMount(async () => {
		await Promise.all([loadMeta(), loadTickets()]);
	});
</script>

<div class="space-y-6">
	<div class="flex flex-wrap items-start justify-between gap-4">
		<div>
			<h1 class="text-2xl font-bold text-slate-900">Helpdesk & Tiket Layanan IT</h1>
			<p class="mt-1 text-sm text-slate-600">
				Antrean gangguan (Incident) & permintaan layanan (Service Request), pemantauan target SLA,
				serta pencatatan atas nama karyawan (Log on Behalf).
			</p>
		</div>
		<div class="flex flex-wrap gap-2">
			<button
				type="button"
				onclick={() => (showCategoryPanel = !showCategoryPanel)}
				class="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50"
			>
				{showCategoryPanel ? 'Tutup Panel Kategori SLA' : 'Kelola Kategori & SLA'}
			</button>
			<button
				type="button"
				onclick={() => (showCreateForm = !showCreateForm)}
				class="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800"
			>
				{showCreateForm ? 'Tutup Form Tiket' : '+ Catat Tiket (Log on Behalf)'}
			</button>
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

	{#if showCategoryPanel}
		<div class="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
			<div class="flex items-center justify-between">
				<h2 class="text-base font-bold text-slate-900">Pengaturan Kategori Tiket & Target SLA</h2>
				<span class="text-xs text-slate-500">Khusus Admin</span>
			</div>

			<form class="grid grid-cols-1 gap-3 md:grid-cols-5" onsubmit={handleCreateCategory}>
				<div class="md:col-span-2">
					<label for="cat-name" class="block text-xs font-semibold text-slate-700">
						Nama Kategori Baru
					</label>
					<input
						id="cat-name"
						type="text"
						required
						minlength="2"
						bind:value={catName}
						placeholder="Mis. Jaringan & WiFi, Printer, Akun ERP"
						class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
					/>
				</div>
				<div>
					<label for="cat-type" class="block text-xs font-semibold text-slate-700">
						Jenis Bawaan
					</label>
					<select
						id="cat-type"
						bind:value={catDefaultType}
						class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
					>
						<option value="INCIDENT">{SupportTicketTypeLabels.INCIDENT}</option>
						<option value="SERVICE_REQUEST">{SupportTicketTypeLabels.SERVICE_REQUEST}</option>
					</select>
				</div>
				<div>
					<label for="cat-resp" class="block text-xs font-semibold text-slate-700">
						SLA Respon (menit)
					</label>
					<input
						id="cat-resp"
						type="number"
						min="5"
						required
						bind:value={catResponseMin}
						class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
					/>
				</div>
				<div>
					<label for="cat-resv" class="block text-xs font-semibold text-slate-700">
						SLA Selesai (menit)
					</label>
					<div class="mt-1 flex gap-2">
						<input
							id="cat-resv"
							type="number"
							min="10"
							required
							bind:value={catResolveMin}
							class="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
						/>
						<button
							type="submit"
							disabled={savingCat}
							class="shrink-0 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-bold text-white hover:bg-slate-800 disabled:opacity-50"
						>
							Tambah
						</button>
					</div>
				</div>
			</form>

			{#if editCatId}
				<form
					class="grid grid-cols-1 gap-3 rounded-lg border border-slate-200 bg-slate-50 p-3.5 md:grid-cols-6"
					onsubmit={handleSaveEditCategory}
				>
					<div class="md:col-span-2">
						<label for="ec-name" class="block text-xs font-semibold text-slate-700">
							Ubah Nama Kategori
						</label>
						<input
							id="ec-name"
							type="text"
							required
							bind:value={editCatName}
							class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
						/>
					</div>
					<div>
						<label for="ec-type" class="block text-xs font-semibold text-slate-700">Jenis</label>
						<select
							id="ec-type"
							bind:value={editCatDefaultType}
							class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
						>
							<option value="INCIDENT">{SupportTicketTypeLabels.INCIDENT}</option>
							<option value="SERVICE_REQUEST">{SupportTicketTypeLabels.SERVICE_REQUEST}</option>
						</select>
					</div>
					<div>
						<label for="ec-resp" class="block text-xs font-semibold text-slate-700">
							Respon (mnt)
						</label>
						<input
							id="ec-resp"
							type="number"
							min="5"
							required
							bind:value={editCatResponseMin}
							class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
						/>
					</div>
					<div>
						<label for="ec-resv" class="block text-xs font-semibold text-slate-700">
							Selesai (mnt)
						</label>
						<input
							id="ec-resv"
							type="number"
							min="10"
							required
							bind:value={editCatResolveMin}
							class="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
						/>
					</div>
					<div class="flex items-end gap-2">
						<label class="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
							<input type="checkbox" bind:checked={editCatActive} />
							Aktif
						</label>
						<button
							type="submit"
							disabled={savingCat}
							class="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-bold text-white"
						>
							Simpan
						</button>
						<button
							type="button"
							onclick={() => (editCatId = null)}
							class="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-600"
						>
							Batal
						</button>
					</div>
				</form>
			{/if}

			<div class="overflow-x-auto">
				<table class="min-w-full divide-y divide-slate-200 text-sm">
					<thead class="bg-slate-50 text-left text-xs font-semibold text-slate-600">
						<tr>
							<th class="px-3 py-2">Kategori</th>
							<th class="px-3 py-2">Jenis Bawaan</th>
							<th class="px-3 py-2">Target Respon</th>
							<th class="px-3 py-2">Target Selesai</th>
							<th class="px-3 py-2">Status</th>
							<th class="px-3 py-2 text-right">Aksi</th>
						</tr>
					</thead>
					<tbody class="divide-y divide-slate-100">
						{#each categories as cat (cat.id)}
							<tr>
								<td class="px-3 py-2 font-semibold text-slate-900">{cat.name}</td>
								<td class="px-3 py-2 text-slate-700">
									{SupportTicketTypeLabels[cat.defaultType]}
								</td>
								<td class="px-3 py-2 text-slate-700">
									{formatMinutesLabel(cat.responseSlaMinutes)}
								</td>
								<td class="px-3 py-2 text-slate-700">
									{formatMinutesLabel(cat.resolveSlaMinutes)}
								</td>
								<td class="px-3 py-2">
									<span
										class="rounded-full px-2 py-0.5 text-xs font-semibold {cat.isActive
											? 'bg-emerald-100 text-emerald-800'
											: 'bg-slate-100 text-slate-600'}"
									>
										{cat.isActive ? 'Aktif' : 'Nonaktif'}
									</span>
								</td>
								<td class="px-3 py-2 text-right">
									<button
										type="button"
										onclick={() => openEditCategory(cat)}
										class="text-xs font-semibold text-slate-700 underline hover:text-slate-900"
									>
										Ubah SLA
									</button>
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		</div>
	{/if}

	{#if showCreateForm}
		<form
			class="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
			onsubmit={handleCreateTicket}
		>
			<h2 class="text-base font-bold text-slate-900">
				Catat Tiket Baru / Atas Nama Karyawan (Log on Behalf)
			</h2>

			<div class="grid grid-cols-1 gap-4 md:grid-cols-3">
				<div>
					<label for="t-req" class="block text-xs font-semibold text-slate-700">
						Pelapor (Kosongkan = Diri Sendiri)
					</label>
					<select
						id="t-req"
						bind:value={newRequesterId}
						class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
					>
						<option value="">-- Atas Nama Saya Sendiri --</option>
						{#each requesterUsers as u (u.id)}
							<option value={u.id}>{u.name} ({u.email})</option>
						{/each}
					</select>
				</div>

				<div>
					<label for="t-cat" class="block text-xs font-semibold text-slate-700">
						Kategori Layanan & SLA *
					</label>
					<select
						id="t-cat"
						required
						bind:value={newCategoryId}
						onchange={onSelectCategoryChange}
						class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
					>
						<option value="" disabled>-- Pilih Kategori --</option>
						{#each categories.filter((c) => c.isActive) as c (c.id)}
							<option value={c.id}>
								{c.name} (Respon {c.responseSlaMinutes}m / Selesai {formatMinutesLabel(
									c.resolveSlaMinutes
								)})
							</option>
						{/each}
					</select>
				</div>

				<div class="grid grid-cols-2 gap-2">
					<div>
						<label for="t-type" class="block text-xs font-semibold text-slate-700">Jenis</label>
						<select
							id="t-type"
							bind:value={newType}
							class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
						>
							<option value="INCIDENT">{SupportTicketTypeLabels.INCIDENT}</option>
							<option value="SERVICE_REQUEST">{SupportTicketTypeLabels.SERVICE_REQUEST}</option>
						</select>
					</div>
					<div>
						<label for="t-prio" class="block text-xs font-semibold text-slate-700">Prioritas</label>
						<select
							id="t-prio"
							bind:value={newPriority}
							class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
						>
							<option value={1}>1 - {SupportTicketPriorityLabels[1]}</option>
							<option value={2}>2 - {SupportTicketPriorityLabels[2]}</option>
							<option value={3}>3 - {SupportTicketPriorityLabels[3]}</option>
						</select>
					</div>
				</div>

				<div>
					<label for="t-asset" class="block text-xs font-semibold text-slate-700">
						Barang Terkait (Opsional)
					</label>
					<select
						id="t-asset"
						bind:value={newAssetId}
						class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
					>
						<option value="">-- Tidak Terkait Aset Tertentu --</option>
						{#each assets as a (a.id)}
							<option value={a.id}>{a.code} — {a.name}</option>
						{/each}
					</select>
				</div>

				<div>
					<label for="t-loc" class="block text-xs font-semibold text-slate-700">
						Lokasi / Ruangan (Opsional)
					</label>
					<select
						id="t-loc"
						bind:value={newLocationId}
						class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
					>
						<option value="">-- Pilih Lokasi --</option>
						{#each locations as loc (loc.id)}
							<option value={loc.id}>{loc.name}</option>
						{/each}
					</select>
				</div>

				<div>
					<label for="t-pic" class="block text-xs font-semibold text-slate-700">
						Tugaskan Langsung ke PIC Teknisi
					</label>
					<select
						id="t-pic"
						bind:value={newAssignedToId}
						class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
					>
						<option value="">-- Belum Ditugaskan (Antrean Baru) --</option>
						{#each staffUsers as s (s.id)}
							<option value={s.id}>{s.name} ({RoleLabels[s.role]})</option>
						{/each}
					</select>
				</div>
			</div>

			<div>
				<label for="t-title" class="block text-xs font-semibold text-slate-700">
					Ringkasan Kendala / Permintaan *
				</label>
				<input
					id="t-title"
					type="text"
					required
					minlength="3"
					bind:value={newTitle}
					placeholder="Contoh: Printer lantai 2 paper jam terus di tray bawah"
					class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
				/>
			</div>

			<div>
				<label for="t-desc" class="block text-xs font-semibold text-slate-700">
					Rincian Kronologi / Kebutuhan *
				</label>
				<textarea
					id="t-desc"
					rows="3"
					required
					minlength="3"
					bind:value={newDescription}
					placeholder="Tulis gejala, pesan error, nomor ekstensi, atau detail permintaan..."
					class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
				></textarea>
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
					disabled={creatingTicket}
					class="rounded-lg bg-slate-900 px-5 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
				>
					{creatingTicket ? 'Menyimpan...' : 'Simpan Tiket Helpdesk'}
				</button>
			</div>
		</form>
	{/if}

	<!-- FILTER ANTREAN -->
	<div class="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs">
		<div class="grid grid-cols-1 gap-3 md:grid-cols-6">
			<div>
				<label for="f-status" class="block text-xs font-semibold text-slate-600">Status</label>
				<select
					id="f-status"
					bind:value={filterStatus}
					onchange={loadTickets}
					class="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 text-sm"
				>
					<option value="">Semua Status</option>
					{#each Object.entries(SupportTicketStatusLabels) as [k, label] (k)}
						<option value={k}>{label}</option>
					{/each}
				</select>
			</div>

			<div>
				<label for="f-type" class="block text-xs font-semibold text-slate-600">Jenis</label>
				<select
					id="f-type"
					bind:value={filterType}
					onchange={loadTickets}
					class="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 text-sm"
				>
					<option value="">Semua Jenis</option>
					<option value="INCIDENT">{SupportTicketTypeLabels.INCIDENT}</option>
					<option value="SERVICE_REQUEST">{SupportTicketTypeLabels.SERVICE_REQUEST}</option>
				</select>
			</div>

			<div>
				<label for="f-prio" class="block text-xs font-semibold text-slate-600">Prioritas</label>
				<select
					id="f-prio"
					bind:value={filterPriority}
					onchange={loadTickets}
					class="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 text-sm"
				>
					<option value="">Semua Prioritas</option>
					<option value="1">Urgent / Tinggi</option>
					<option value="2">Normal</option>
					<option value="3">Rendah</option>
				</select>
			</div>

			<div>
				<label for="f-pic" class="block text-xs font-semibold text-slate-600">PIC Teknisi</label>
				<select
					id="f-pic"
					bind:value={filterAssignedToId}
					onchange={loadTickets}
					class="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 text-sm"
				>
					<option value="">Semua Teknisi</option>
					{#each staffUsers as s (s.id)}
						<option value={s.id}>{s.name}</option>
					{/each}
				</select>
			</div>

			<div class="md:col-span-2">
				<label for="f-q" class="block text-xs font-semibold text-slate-600">
					Cari Kode / Judul / Pelapor
				</label>
				<div class="mt-1 flex gap-2">
					<input
						id="f-q"
						type="text"
						bind:value={filterSearch}
						placeholder="Mis. TKT-202612 atau WiFi"
						class="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
					/>
					<button
						type="button"
						onclick={loadTickets}
						class="rounded-lg bg-slate-900 px-4 py-2 text-xs font-bold text-white hover:bg-slate-800"
					>
						Cari
					</button>
				</div>
			</div>
		</div>

		<div class="mt-3 flex items-center justify-between border-t border-slate-100 pt-3">
			<label class="inline-flex items-center gap-2 text-xs font-semibold text-slate-700">
				<input type="checkbox" bind:checked={filterOverdueOnly} onchange={loadTickets} />
				Hanya tampilkan tiket yang melewati batas SLA (Overdue)
			</label>
			<span class="text-xs text-slate-500">Menampilkan {tickets.length} tiket</span>
		</div>
	</div>

	<!-- TABEL DAFTAR TIKET -->
	<div class="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xs">
		{#if loading}
			<div class="p-8 text-center text-sm text-slate-500">Memuat antrean tiket helpdesk...</div>
		{:else if tickets.length === 0}
			<div class="p-8 text-center text-sm text-slate-500">
				Belum ada tiket helpdesk yang cocok dengan filter saat ini.
			</div>
		{:else}
			<div class="overflow-x-auto">
				<table class="min-w-full divide-y divide-slate-200 text-sm">
					<thead class="bg-slate-50 text-left text-xs font-semibold text-slate-600">
						<tr>
							<th class="px-4 py-3">Kode & SLA</th>
							<th class="px-4 py-3">Kendala / Permintaan</th>
							<th class="px-4 py-3">Pelapor & Sumber</th>
							<th class="px-4 py-3">Status & PIC</th>
							<th class="px-4 py-3">Aset / Lokasi</th>
							<th class="px-4 py-3 text-right">Aksi</th>
						</tr>
					</thead>
					<tbody class="divide-y divide-slate-100">
						{#each tickets as t (t.id)}
							<tr class="hover:bg-slate-50/70">
								<td class="px-4 py-3 align-top">
									<div class="font-mono text-xs font-extrabold text-slate-900">{t.code}</div>
									<div class="mt-1 flex flex-wrap gap-1">
										<span
											class="inline-block rounded-full border px-2 py-0.5 text-[11px] font-bold {slaBadgeClass(
												t.sla.slaState
											)}"
										>
											{slaStateLabel(t.sla.slaState)}
										</span>
										{#if t.priority === 1}
											<span
												class="rounded-full bg-red-600 px-2 py-0.5 text-[11px] font-bold text-white"
											>
												URGENT
											</span>
										{/if}
									</div>
									<div class="mt-1 text-[11px] text-slate-500">
										Selesai: {formatMinutesLabel(t.sla.resolveRemainingMinutes)}
									</div>
								</td>

								<td class="px-4 py-3 align-top">
									<div class="font-semibold text-slate-900">{t.title}</div>
									<div class="mt-0.5 text-xs text-slate-500">
										{t.category.name} · {SupportTicketTypeLabels[t.type]}
									</div>
									{#if t.satisfactionRating}
										<div class="mt-1 text-xs font-semibold text-amber-700">
											Rating Pelapor: {'★'.repeat(t.satisfactionRating)}{'☆'.repeat(
												5 - t.satisfactionRating
											)} ({t.satisfactionRating}/5)
										</div>
									{/if}
								</td>

								<td class="px-4 py-3 align-top text-xs">
									<div class="font-semibold text-slate-900">
										{t.requester?.name || t.guestReporterName || 'Pelapor QR'}
									</div>
									{#if !t.requester && (t.guestReporterNik || t.guestReporterContact)}
										<div class="text-slate-600">
											{[t.guestReporterNik, t.guestReporterContact].filter(Boolean).join(' · ')}
										</div>
									{/if}
									<div class="text-slate-500">{SupportTicketSourceLabels[t.source]}</div>
									<div class="text-slate-400">
										{new Date(t.createdAt).toLocaleString('id-ID')}
									</div>
								</td>

								<td class="px-4 py-3 align-top text-xs">
									<span
										class="inline-block rounded-full bg-slate-100 px-2.5 py-0.5 font-bold text-slate-800"
									>
										{SupportTicketStatusLabels[t.status]}
									</span>
									<div class="mt-1 text-slate-600">
										PIC: <strong class="text-slate-900">{t.assignedTo?.name || 'Belum ada'}</strong>
									</div>
									{#if t.totalSpentMinutes > 0}
										<div class="text-[11px] text-slate-500">
											Worklog: {t.totalSpentMinutes} mnt
										</div>
									{/if}
								</td>

								<td class="px-4 py-3 align-top text-xs text-slate-700">
									{#if t.asset}
										<div class="font-mono font-bold text-slate-900">{t.asset.code}</div>
										<div>{t.asset.name}</div>
									{/if}
									{#if t.location}
										<div class="text-slate-500">Lokasi: {t.location.name}</div>
									{/if}
									{#if !t.asset && !t.location}
										<span class="text-slate-400">-</span>
									{/if}
								</td>

								<td class="px-4 py-3 text-right align-top">
									<a
										href={`/admin/helpdesk/${t.id}`}
										class="inline-block rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-bold text-white hover:bg-slate-800"
									>
										Buka Detail →
									</a>
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}
	</div>
</div>
