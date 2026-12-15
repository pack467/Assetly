<script lang="ts">
	import { OutageSeverityLabels } from '$lib/shared/enums';

	export interface ActiveOutageItem {
		id: string;
		title: string;
		message: string;
		serviceName: string;
		vendorName: string | null;
		severity: keyof typeof OutageSeverityLabels;
		startedAt: string;
		estimatedUpAt: string | null;
	}

	let {
		outages = [],
		compact = false,
		showNoDuplicateHint = false
	}: {
		outages?: ActiveOutageItem[];
		compact?: boolean;
		showNoDuplicateHint?: boolean;
	} = $props();

	function bannerColorClass(severity: keyof typeof OutageSeverityLabels): string {
		if (severity === 'MAJOR_OUTAGE') return 'border-red-300 bg-red-50 text-red-950';
		if (severity === 'DEGRADED') return 'border-amber-300 bg-amber-50 text-amber-950';
		return 'border-blue-300 bg-blue-50 text-blue-950';
	}

	function badgeColorClass(severity: keyof typeof OutageSeverityLabels): string {
		if (severity === 'MAJOR_OUTAGE') return 'bg-red-700 text-white';
		if (severity === 'DEGRADED') return 'bg-amber-700 text-white';
		return 'bg-blue-700 text-white';
	}
</script>

{#if outages.length > 0}
	<div class="space-y-2 print:hidden" role="status" aria-live="polite">
		{#each outages as o (o.id)}
			<div
				class="rounded-xl border px-4 py-3 shadow-2xs {bannerColorClass(o.severity)} {compact
					? 'text-xs'
					: 'text-sm'}"
			>
				<div class="flex flex-wrap items-center justify-between gap-2">
					<div class="flex flex-wrap items-center gap-2">
						<span
							class="rounded-full px-2 py-0.5 text-[10px] font-extrabold uppercase tracking-wide {badgeColorClass(
								o.severity
							)}"
						>
							{OutageSeverityLabels[o.severity] ?? o.severity}
						</span>
						<strong class="font-extrabold">
							Sedang ada gangguan {o.serviceName}: {o.title}
						</strong>
					</div>
					{#if o.estimatedUpAt}
						<span class="text-[11px] font-semibold opacity-90">
							Estimasi pulih: {new Date(o.estimatedUpAt).toLocaleString('id-ID')}
						</span>
					{/if}
				</div>
				<p class="mt-1 leading-relaxed opacity-95">{o.message}</p>
				{#if showNoDuplicateHint}
					<p class="mt-1 text-xs font-bold">
						Tim IT sedang menangani gangguan ini — Anda tidak perlu lapor ulang bila kendala Anda
						sama.
					</p>
				{/if}
			</div>
		{/each}
	</div>
{/if}
