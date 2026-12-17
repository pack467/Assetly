<script lang="ts">
	import { labels, field, button, badge, message, type Reader } from '$lib/client/inventory';
	let {
		value = $bindable(),
		read,
		onlyAsset = false
	}: { value: Record<string, string>; read: Reader; onlyAsset?: boolean } = $props();
	const paths: Record<string, string> = {
		supportTicketId: 'support-tickets',
		maintenanceTicketId: 'maintenance-tickets',
		assetId: 'assets',
		departmentId: 'departments/lookup',
		recipientUserId: 'ticket-categories'
	};
	let kind = $state('assetId'),
		search = $state(''),
		names = $state<Record<string, string>>({}),
		options = $state<{ id: string; text: string }[]>([]),
		notice = $state(''),
		busy = $state(false);
	async function lookup() {
		busy = true;
		notice = '';
		options = [];
		try {
			const result = await read(
				paths[kind] + '?onlyActive=true&pageSize=50&search=' + encodeURIComponent(search.trim())
			);
			const rows = (result.requesterUsers ?? result.items) as {
				id: string;
				name?: string;
				code?: string;
				title?: string;
				problem?: string;
				status?: string;
			}[];
			options = rows
				.map((r) => ({
					id: r.id,
					text: [r.code || r.id.slice(0, 8), r.name || r.title || r.problem, r.status]
						.filter(Boolean)
						.join(' · ')
				}))
				.filter(
					(r) => kind !== 'recipientUserId' || r.text.toLowerCase().includes(search.toLowerCase())
				);
			if (!options.length) notice = 'Tidak ditemukan. Coba kata kunci lain.';
		} catch (e) {
			notice = message(e);
		} finally {
			busy = false;
		}
	}
	function choose(id: string) {
		if (!id) return;
		names[id] = options.find((o) => o.id === id)!.text;
		value = { ...value, [kind]: id };
		options = [];
		search = '';
	}
</script>

<div class="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-3">
	<div class="flex flex-wrap gap-2">
		{#if !onlyAsset}<select
				class={field + ' sm:max-w-44'}
				aria-label="Jenis tujuan"
				disabled={busy}
				bind:value={kind}
				onchange={() => {
					options = [];
					notice = '';
				}}
				>{#each Object.entries(labels) as [key, text] (key)}<option value={key}>{text}</option
					>{/each}</select
			>{/if}
		<input
			class={field + ' flex-1'}
			aria-label="Cari tujuan"
			placeholder={'Cari ' + labels[kind].toLowerCase()}
			bind:value={search}
			disabled={busy}
			onkeydown={(e) => {
				if (e.key === 'Enter') {
					e.preventDefault();
					lookup();
				}
			}}
		/>
		<button type="button" class={button} disabled={busy} onclick={lookup}>Cari tujuan</button>
	</div>
	{#if notice}<p class="text-xs text-amber-900">{notice}</p>{/if}
	{#if options.length}<select
			aria-label="Pilih tujuan"
			class={field}
			onchange={(e) => choose(e.currentTarget.value)}
			><option value="">Pilih hasil pencarian</option>{#each options as o (o.id)}<option
					value={o.id}>{o.text}</option
				>{/each}</select
		>{/if}
	{#each Object.entries(value) as [k, id] (k)}
		<button
			type="button"
			class={badge + ' max-w-full border border-teal-200 break-all'}
			title="Hapus tujuan"
			onclick={() =>
				(value = Object.fromEntries(Object.entries(value).filter(([key]) => key !== k)))}
			>{labels[k]} · {names[id] ?? id} ×</button
		>
	{/each}
</div>
