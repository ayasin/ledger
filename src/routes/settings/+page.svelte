<script lang="ts">
	import Navigation from '$lib/components/Navigation.svelte';
	import Card from '$lib/components/Card.svelte';
	import Button from '$lib/components/Button.svelte';
	import TextInput from '$lib/components/TextInput.svelte';
	import { onMount } from 'svelte';

	interface AiSettings {
		enabled: boolean;
		baseUrl: string;
		model: string;
		hasApiKey: boolean;
		updatedAt: string;
	}

	interface TestResult {
		ok: boolean;
		models: string[];
		modelAvailable: boolean;
		latencyMs: number;
	}

	let loading = $state(true);
	let saving = $state(false);
	let testing = $state(false);
	let error = $state('');
	let success = $state('');
	let testError = $state('');
	let testResult = $state<TestResult | null>(null);

	let settings = $state<AiSettings>({
		enabled: false,
		baseUrl: 'https://ollama.com/v1',
		model: '',
		hasApiKey: false,
		updatedAt: ''
	});

	onMount(async () => {
		await loadSettings();
	});

	function getAuthHeaders(): HeadersInit {
		const token = localStorage.getItem('auth_token');
		return {
			'Content-Type': 'application/json',
			...(token ? { Authorization: `Bearer ${token}` } : {})
		};
	}

	async function loadSettings() {
		loading = true;
		error = '';
		try {
			const response = await fetch('/api/settings/ai', { headers: getAuthHeaders() });
			const body = await response.json();
			if (!response.ok) {
				error = body.error?.message || 'Failed to load AI settings';
				return;
			}
			settings = body.data;
		} catch (err) {
			console.error('Failed to load AI settings:', err);
			error = 'Failed to load AI settings';
		} finally {
			loading = false;
		}
	}

	async function saveSettings() {
		saving = true;
		error = '';
		success = '';
		try {
			const response = await fetch('/api/settings/ai', {
				method: 'PUT',
				headers: getAuthHeaders(),
				body: JSON.stringify({
					enabled: settings.enabled,
					baseUrl: settings.baseUrl,
					model: settings.model
				})
			});
			const body = await response.json();
			if (!response.ok) {
				error = body.error?.message || 'Failed to save AI settings';
				return;
			}
			settings = body.data;
			success = 'AI settings saved.';
		} catch (err) {
			console.error('Failed to save AI settings:', err);
			error = 'Failed to save AI settings';
		} finally {
			saving = false;
		}
	}

	async function testConnection() {
		testing = true;
		testError = '';
		testResult = null;
		try {
			const response = await fetch('/api/settings/ai/test', {
				method: 'POST',
				headers: getAuthHeaders()
			});
			const body = await response.json();
			if (!response.ok) {
				testError = body.error?.message || 'Connection test failed';
				return;
			}
			testResult = body.data;
		} catch (err) {
			console.error('Failed to test AI connection:', err);
			testError = 'Connection test failed';
		} finally {
			testing = false;
		}
	}
</script>

<svelte:head>
	<title>Settings - Accounting App</title>
</svelte:head>

<div class="min-h-screen bg-gray-50">
	<Navigation />

	<main class="max-w-3xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
		<div class="mb-6">
			<h1 class="text-2xl font-bold text-gray-900">Settings</h1>
			<p class="mt-1 text-sm text-gray-600">Configure AI features for this ledger.</p>
		</div>

		{#if loading}
			<div class="text-center py-12">
				<div class="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
				<p class="mt-2 text-sm text-gray-600">Loading settings...</p>
			</div>
		{:else}
			<Card
				title="AI Provider"
				subtitle="Uses Ollama's OpenAI-compatible API. Default is https://ollama.com/v1 (Ollama Cloud); for local Ollama use http://localhost:11434/v1."
			>
				<form
					class="flex flex-col gap-5"
					onsubmit={(event) => {
						event.preventDefault();
						saveSettings();
					}}
				>
					{#if error}
						<div class="p-4 bg-red-50 border border-red-200 rounded-md">
							<p class="text-sm text-red-600">{error}</p>
						</div>
					{/if}

					{#if success}
						<div class="p-4 bg-green-50 border border-green-200 rounded-md">
							<p class="text-sm text-green-700">{success}</p>
						</div>
					{/if}

					<label class="flex items-center gap-3 text-sm font-medium text-gray-700">
						<input
							type="checkbox"
							bind:checked={settings.enabled}
							class="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
						/>
						Enable AI features
					</label>

					<TextInput
						label="OpenAI-compatible base URL"
						placeholder="https://ollama.com/v1"
						bind:value={settings.baseUrl}
						disabled={saving}
						required
					/>

					<TextInput
						label="Model"
						placeholder="gemma4:31b"
						bind:value={settings.model}
						disabled={saving}
					/>

					<div class="rounded-md border border-gray-200 bg-gray-50 p-4">
						<p class="text-sm font-medium text-gray-800">API key</p>
						{#if settings.hasApiKey}
							<p class="mt-1 text-sm text-green-700">
								Configured via the <code>AI_API_KEY</code> environment variable.
							</p>
						{:else}
							<p class="mt-1 text-sm text-gray-600">
								Not configured. Set <code>AI_API_KEY</code> in your environment (required for
								Ollama Cloud, optional for local Ollama), then restart the app.
							</p>
						{/if}
						<p class="mt-2 text-xs text-gray-500">
							API keys are read from the environment, not stored in the database.
						</p>
					</div>

					<div class="flex flex-wrap gap-3 pt-2">
						<Button type="submit" disabled={saving}>
							{#if saving} Saving... {:else} Save Settings {/if}
						</Button>
						<Button
							type="button"
							variant="outline"
							disabled={testing || !settings.enabled}
							onclick={testConnection}
						>
							{#if testing} Testing... {:else} Test Connection {/if}
						</Button>
					</div>

					{#if testError}
						<div class="p-4 bg-red-50 border border-red-200 rounded-md">
							<p class="text-sm text-red-600">{testError}</p>
						</div>
					{/if}

					{#if testResult}
						<div class="p-4 bg-green-50 border border-green-200 rounded-md space-y-2">
							<p class="text-sm font-medium text-green-800">
								Connection successful ({testResult.latencyMs}ms)
							</p>
							<p class="text-sm text-green-700">
								Configured model {testResult.modelAvailable ? 'is available' : 'was not found in the model list'}.
							</p>
							{#if testResult.models.length > 0}
								<p class="text-xs text-green-700">
									Models: {testResult.models.slice(0, 20).join(', ')}{testResult.models.length > 20
										? ` (+${testResult.models.length - 20} more)`
										: ''}
								</p>
							{/if}
						</div>
					{/if}
				</form>
			</Card>
		{/if}
	</main>
</div>
