<script lang="ts">
	import NetworkDirectory from '$lib/components/NetworkDirectory.svelte';
	import { mobileApi } from '$lib/client/api';
	import { mobileResult } from '$lib/client/inventory';
	async function read(path: string) {
		return mobileResult(await mobileApi.get('/api/v1/' + path));
	}
</script>

<NetworkDirectory {read} />
