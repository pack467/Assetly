<script lang="ts">
	import NetworkDirectory from '$lib/components/NetworkDirectory.svelte';
	import { adminRequest } from '$lib/client/cmdb';
</script>

<NetworkDirectory read={adminRequest} write={adminRequest} />
