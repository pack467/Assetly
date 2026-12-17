<script lang="ts">
	import { onMount } from 'svelte';
	import { Capacitor } from '@capacitor/core';
	import { goto } from '$app/navigation';
	import { asset } from '$app/paths';

	onMount(() => {
		if (Capacitor.isNativePlatform()) {
			goto('/m', { replaceState: true }).catch(() => {});
		}
	});
</script>

<main class="mx-auto flex min-h-screen max-w-3xl flex-col justify-center p-8">
	<div class="rounded-2xl border border-slate-200 bg-white p-8 shadow-sm">
		<img src={asset('/brand/itam-wordmark.svg')} alt="ITAM" class="h-12 w-auto" />
		<p class="mt-3 text-sm text-slate-600">
			Sistem Manajemen Aset IT — peminjaman, serah terima dua pihak, dan pengawasan shift. Pilih
			antarmuka untuk melanjutkan:
		</p>
		<div class="mt-6 flex flex-wrap gap-3">
			<a
				href="/admin"
				class="rounded-xl bg-slate-900 px-5 py-2.5 text-sm font-semibold text-white hover:bg-slate-800"
			>
				Portal Web Admin (/admin)
			</a>
			<a
				href="/m"
				class="rounded-xl border border-slate-300 bg-white px-5 py-2.5 text-sm font-semibold text-slate-800 hover:bg-slate-100"
			>
				Aplikasi Lapangan Mobile (/m)
			</a>
		</div>
	</div>
</main>
