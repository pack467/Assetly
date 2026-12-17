<script lang="ts">
	let { seats }: { seats?: { code: string; id: string; name: string }[] } = $props();
</script>

{#if seats?.length}
	<div class="my-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
		<strong>{seats.length} seat perangkat aktif</strong> · Tidak dilepas otomatis. Tinjau saat
		pengembalian, kehilangan atau afkir.
		{#each seats as seat (seat.id)}<a
				class="block font-medium underline"
				href={'/admin/licenses/' + seat.id}>{seat.code} · {seat.name}</a
			>{/each}
	</div>
{/if}
