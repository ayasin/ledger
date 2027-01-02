<script lang="ts">
	import '../app.css';
	import '@fortawesome/fontawesome-free/css/all.min.css';
	import ConfirmationDialog from '$lib/components/ConfirmationDialog.svelte';
	import { confirmationStore } from '$lib/stores/confirmationStore';
	import { onMount } from 'svelte';
	import { browser, dev } from '$app/environment';

	let { children } = $props();

	const confirmation = $derived($confirmationStore);

	onMount(() => {
		if (!browser || !('serviceWorker' in navigator)) return;
		if (dev) {
			// Never run a service worker in development; clean up any older registration/cache
			// that could otherwise serve stale Vite source modules after edits.
			void (async () => {
				try {
					const registrations = await navigator.serviceWorker.getRegistrations();
					await Promise.all(registrations.map((registration) => registration.unregister()));
					if ('caches' in window) {
						const keys = await caches.keys();
						await Promise.all(keys.map((key) => caches.delete(key)));
					}
				} catch (error) {
					console.error('Failed to clean up development service worker:', error);
				}
			})();
			return;
		}
		navigator.serviceWorker.register('/sw.js').catch((err) => {
			console.error('Service worker registration failed:', err);
		});
	});
</script>

<svelte:head>
	<link rel="icon" type="image/svg+xml" href="/icons/icon.svg" />
</svelte:head>

{@render children()}

<ConfirmationDialog
	open={confirmation.open}
	title={confirmation.title}
	message={confirmation.message || ''}
	confirmText={confirmation.confirmText}
	cancelText={confirmation.cancelText}
	variant={confirmation.variant}
	onconfirm={confirmationStore.handleConfirm}
	oncancel={confirmationStore.handleCancel}
/>
