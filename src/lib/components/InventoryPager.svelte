<script lang="ts">
	import { button } from '$lib/client/inventory';
	let { current, total, go }: { current: number; total: number; go: (n: number) => void } =
		$props();
</script>

{#if total > 1}<div class="flex items-center justify-between gap-2 text-xs text-slate-600">
		<button class={button} type="button" disabled={current <= 1} onclick={() => go(current - 1)}
			>Sebelumnya</button
		>{current} / {total}<button
			class={button}
			type="button"
			disabled={current >= total}
			onclick={() => go(current + 1)}>Berikutnya</button
		>
	</div>{/if}
