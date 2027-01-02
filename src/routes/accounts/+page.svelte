<script lang="ts">
	import Navigation from '$lib/components/Navigation.svelte';
	import Card from '$lib/components/Card.svelte';
	import Button from '$lib/components/Button.svelte';
	import Modal from '$lib/components/Modal.svelte';
	import TextInput from '$lib/components/TextInput.svelte';
	import CsvImportModal, { type ImportData, type ImportPdfData } from '$lib/components/CsvImportModal.svelte';
	import { confirm } from '$lib/stores/confirmationStore';
	import { onMount } from 'svelte';

	interface Account {
		id: number;
		code: string;
		name: string;
		type: string;
		description: string | null;
		status: string;
		currency: string;
	}

	interface LikelyReceiptMatch {
		receipt_id: number;
		receipt_filename: string;
		item_id: number;
		item_index: number;
		extracted: {
			merchant: string | null;
			date: string | null;
			total_cents: number | null;
			currency: string | null;
		};
		score: number;
		confidence: 'high' | 'medium' | 'low';
		reasons: string[];
		mismatches: string[];
	}

	interface ImportResult {
		success: number;
		failed: number;
		errors: string[];
		transactionIds: number[];
		queued: number;
		matchedRows: number;
		likelyMatches: Array<{
			transactionId: number;
			rowNumber: number;
			counterparty: string | null;
			amountCents: number;
			currency: string | null;
			likelyMatches: LikelyReceiptMatch[];
		}>;
	}

	let accounts = $state<Account[]>([]);
	let loading = $state(true);
	let addAccountModalOpen = $state(false);
	let editAccountModalOpen = $state(false);
	let viewAccountModalOpen = $state(false);
	let importModalOpen = $state(false);
	let selectedAccount = $state<Account | null>(null);
	let importResultModalOpen = $state(false);
	let importResult = $state<ImportResult | null>(null);
	let importAttachmentError = $state('');
	let attachingKey = $state<string | null>(null);
	let attachedItemIds = $state<number[]>([]);

	let newAccount = $state({
		code: '',
		name: '',
		type: 'asset',
		description: '',
		currency: 'USD'
	});

	let editAccount = $state({
		id: 0,
		code: '',
		name: '',
		type: 'asset',
		description: '',
		currency: 'USD'
	});

	const accountTypes = ['asset', 'liability', 'equity', 'revenue', 'expense'];

	onMount(async () => {
		try {
			await fetchAccounts();
		} catch (error) {
			console.error('Error loading accounts:', error);
		} finally {
			loading = false;
		}
	});

	function getAuthHeaders(): HeadersInit {
		const token = localStorage.getItem('auth_token');
		return {
			'Content-Type': 'application/json',
			...(token ? { Authorization: `Bearer ${token}` } : {})
		};
	}

	async function fetchAccounts() {
		try {
			const response = await fetch('/api/accounts?limit=1000&sort=code', {
				headers: getAuthHeaders()
			});

			if (!response.ok) {
				console.error('Failed to fetch accounts:', response.status, response.statusText);
				return;
			}

			const data = await response.json();
			if (data.data) {
				accounts = data.data;
			}
		} catch (error) {
			console.error('Failed to fetch accounts:', error);
		}
	}

	async function handleAddAccount() {
		try {
			const response = await fetch('/api/accounts', {
				method: 'POST',
				headers: getAuthHeaders(),
				body: JSON.stringify({
					code: newAccount.code,
					name: newAccount.name,
					type: newAccount.type,
					description: newAccount.description || null,
					currency: newAccount.currency,
					status: 'active'
				})
			});

			if (response.ok) {
				addAccountModalOpen = false;
				await fetchAccounts();
				newAccount = {
					code: '',
					name: '',
					type: 'asset',
					description: '',
					currency: 'USD'
				};
			} else {
				const error = await response.json();
				alert(error.error?.message || 'Failed to create account');
			}
		} catch (error) {
			console.error('Failed to create account:', error);
			alert('Failed to create account');
		}
	}

	function handleViewAccount(account: Account) {
		selectedAccount = account;
		viewAccountModalOpen = true;
	}

	function handleEditAccount(account: Account) {
		selectedAccount = account;
		editAccount = {
			id: account.id,
			code: account.code,
			name: account.name,
			type: account.type,
			description: account.description || '',
			currency: account.currency
		};
		editAccountModalOpen = true;
	}

	async function handleUpdateAccount() {
		if (!selectedAccount) return;

		try {
			const payload: any = {
				code: editAccount.code,
				name: editAccount.name,
				type: editAccount.type,
				currency: editAccount.currency
			};

			// Only include description if it has a value
			if (editAccount.description) {
				payload.description = editAccount.description;
			}

			const response = await fetch(`/api/accounts/${selectedAccount.id}`, {
				method: 'PATCH',
				headers: getAuthHeaders(),
				body: JSON.stringify(payload)
			});

			if (response.ok) {
				editAccountModalOpen = false;
				await fetchAccounts();
			} else {
				const error = await response.json();
				console.error('Update account error:', error);
				const errorMessage = error.error?.details
					? `Validation failed: ${JSON.stringify(error.error.details)}`
					: error.error?.message || 'Failed to update account';
				alert(errorMessage);
			}
		} catch (error) {
			console.error('Failed to update account:', error);
			alert('Failed to update account');
		}
	}

	async function handleDeleteAccount(id: number) {
		const confirmed = await confirm(
			'Are you sure you want to delete this account? This action cannot be undone.',
			{
				title: 'Delete Account',
				confirmText: 'Delete',
				cancelText: 'Cancel',
				variant: 'danger'
			}
		);

		if (!confirmed) {
			return;
		}

		try {
			const response = await fetch(`/api/accounts/${id}`, {
				method: 'DELETE',
				headers: getAuthHeaders()
			});

			if (!response.ok) {
				const error = await response.json();
				alert(error.error?.message || 'Failed to delete account');
				return;
			}

			accounts = accounts.filter(a => a.id !== id);
			editAccountModalOpen = false;
			viewAccountModalOpen = false;
			selectedAccount = null;
		} catch (error) {
			console.error('Failed to delete account:', error);
			alert('Failed to delete account');
		}
	}

	function handleImportClick(account: Account) {
		selectedAccount = account;
		importModalOpen = true;
	}

	function showImportResult(result: ImportResult) {
		importResult = result;
		attachedItemIds = [];
		importAttachmentError = '';
		importModalOpen = false;
		importResultModalOpen = true;
	}

	async function handleImport(data: ImportData) {
		try {
			const response = await fetch('/api/transactions/import', {
				method: 'POST',
				headers: getAuthHeaders(),
				body: JSON.stringify(data)
			});

			if (!response.ok) {
				const error = await response.json();
				alert(error.error?.message || 'Failed to import transactions');
				return;
			}

			const result = await response.json();
			showImportResult(result.data);
		} catch (error) {
			console.error('Failed to import transactions:', error);
			alert('Failed to import transactions');
		}
	}

	async function handlePdfImport(data: ImportPdfData) {
		try {
			const response = await fetch('/api/transactions/import/pdf/commit', {
				method: 'POST',
				headers: getAuthHeaders(),
				body: JSON.stringify(data)
			});

			if (!response.ok) {
				const error = await response.json();
				alert(error.error?.message || 'Failed to import statement transactions');
				return;
			}

			const result = await response.json();
			showImportResult(result.data);
		} catch (error) {
			console.error('Failed to import statement transactions:', error);
			alert('Failed to import statement transactions');
		}
	}

	async function handleAttachLikelyMatch(transactionId: number, match: LikelyReceiptMatch) {
		const key = `${transactionId}-${match.item_id}`;
		attachingKey = key;
		importAttachmentError = '';
		try {
			const response = await fetch(`/api/receipts/${match.receipt_id}/confirm`, {
				method: 'POST',
				headers: getAuthHeaders(),
				body: JSON.stringify({
					transaction_id: transactionId,
					item_id: match.item_id
				})
			});
			const body = await response.json();
			if (!response.ok) {
				importAttachmentError = body.error?.message || 'Failed to attach receipt';
				return;
			}
			attachedItemIds = [...attachedItemIds, match.item_id];
		} catch (error) {
			console.error('Failed to attach receipt:', error);
			importAttachmentError = 'Failed to attach receipt';
		} finally {
			attachingKey = null;
		}
	}

	function formatCents(cents: number): string {
		return (cents / 100).toFixed(2);
	}

	function getTypeColor(type: string): string {
		switch (type) {
			case 'asset':
				return 'bg-blue-100 text-blue-800';
			case 'liability':
				return 'bg-red-100 text-red-800';
			case 'equity':
				return 'bg-purple-100 text-purple-800';
			case 'revenue':
				return 'bg-green-100 text-green-800';
			case 'expense':
				return 'bg-orange-100 text-orange-800';
			default:
				return 'bg-gray-100 text-gray-800';
		}
	}
</script>

<svelte:head>
	<title>Accounts - Accounting App</title>
</svelte:head>

<div class="min-h-screen bg-gray-50">
	<Navigation />

	<main class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
		<div class="mb-8 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
			<div>
				<h1 class="text-3xl font-bold text-gray-900">Chart of Accounts</h1>
				<p class="mt-1 text-sm text-gray-600">Manage your accounting accounts</p>
			</div>
			<Button onclick={() => addAccountModalOpen = true}>
				<svg class="w-5 h-5 mr-2" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
					<path stroke-linecap="round" stroke-linejoin="round" d="M12 4v16m8-8H4" />
				</svg>
				Add Account
			</Button>
		</div>

		<Card title="All Accounts" subtitle="Your chart of accounts">
			{#if loading}
				<div class="text-center py-12">
					<div class="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
					<p class="mt-2 text-sm text-gray-600">Loading accounts...</p>
				</div>
			{:else if accounts.length === 0}
				<div class="text-center py-12">
					<svg class="mx-auto h-12 w-12 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
						<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16m14 0h2m-2 0h-5m-9 0H3m2 0h5M9 7h1m-1 4h1m4-4h1m-1 4h1m-5 10v-5a1 1 0 011-1h2a1 1 0 011 1v5m-4 0h4" />
					</svg>
					<h3 class="mt-2 text-sm font-medium text-gray-900">No accounts</h3>
					<p class="mt-1 text-sm text-gray-500">Get started by creating your first account.</p>
					<div class="mt-6">
						<Button onclick={() => addAccountModalOpen = true}>
							Add Account
						</Button>
					</div>
				</div>
			{:else}
				<!-- Mobile Card View -->
				<div class="space-y-3 md:hidden">
					{#each accounts as account}
						<div
							class="bg-white border border-gray-200 rounded-lg p-4 cursor-pointer hover:shadow-md transition-shadow"
							onclick={() => handleViewAccount(account)}
							role="button"
							tabindex="0"
							onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') handleViewAccount(account); }}
						>
							<div class="flex items-start justify-between mb-3">
								<div class="flex-1 min-w-0">
									<div class="flex items-center gap-2 mb-1">
										<span class="text-sm font-semibold text-gray-900">{account.code}</span>
										<span class="px-2 py-0.5 text-xs font-semibold rounded-full {getTypeColor(account.type)}">
											{account.type}
										</span>
									</div>
									<div class="text-sm text-gray-900 font-medium mb-1">{account.name}</div>
									<div class="text-xs text-gray-500">{account.currency}</div>
								</div>
								<div class="flex gap-2 ml-2">
									<button
										onclick={(e) => { e.stopPropagation(); handleImportClick(account); }}
										class="text-blue-600 hover:text-blue-900 p-2"
										title="Import CSV"
									>
										<svg class="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
											<path stroke-linecap="round" stroke-linejoin="round" d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12" />
										</svg>
									</button>
									<button
										onclick={(e) => { e.stopPropagation(); handleEditAccount(account); }}
										class="text-gray-600 hover:text-gray-900 p-2"
										title="Edit"
									>
										<i class="fas fa-edit"></i>
									</button>
								</div>
							</div>
							{#if account.description}
								<div class="text-xs text-gray-600 truncate">{account.description}</div>
							{/if}
						</div>
					{/each}
				</div>

				<!-- Desktop Table View -->
				<div class="hidden md:block overflow-x-auto">
					<table class="min-w-full divide-y divide-gray-200">
						<thead class="bg-gray-50">
							<tr>
								<th class="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Code</th>
								<th class="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Name</th>
								<th class="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Type</th>
								<th class="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Description</th>
								<th class="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Currency</th>
								<th class="px-6 py-3 text-right text-xs font-medium text-gray-500 uppercase tracking-wider">Actions</th>
							</tr>
						</thead>
						<tbody class="bg-white divide-y divide-gray-200">
							{#each accounts as account}
								<tr
									class="hover:bg-gray-50 transition-colors cursor-pointer"
									onclick={() => handleViewAccount(account)}
									role="button"
									tabindex="0"
									onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') handleViewAccount(account); }}
								>
									<td class="px-6 py-4 whitespace-nowrap text-sm font-medium text-gray-900">
										{account.code}
									</td>
									<td class="px-6 py-4 whitespace-nowrap text-sm text-gray-900">
										{account.name}
									</td>
									<td class="px-6 py-4 whitespace-nowrap">
										<span class="px-2 py-1 inline-flex text-xs leading-5 font-semibold rounded-full {getTypeColor(account.type)}">
											{account.type}
										</span>
									</td>
									<td class="px-6 py-4 text-sm text-gray-600 max-w-xs truncate">
										{account.description || '-'}
									</td>
									<td class="px-6 py-4 whitespace-nowrap text-sm text-gray-600">
										{account.currency}
									</td>
									<td class="px-6 py-4 whitespace-nowrap text-right text-sm font-medium">
										<div class="flex justify-end gap-3">
											<button
												onclick={(e) => { e.stopPropagation(); handleImportClick(account); }}
												class="text-blue-600 hover:text-blue-900 transition-colors"
												title="Import CSV"
											>
												<svg class="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
													<path stroke-linecap="round" stroke-linejoin="round" d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12" />
												</svg>
											</button>
											<button
												onclick={(e) => { e.stopPropagation(); handleEditAccount(account); }}
												class="text-gray-600 hover:text-gray-900 transition-colors"
												title="Edit account"
											>
												<svg class="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
													<path stroke-linecap="round" stroke-linejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
												</svg>
											</button>
										</div>
									</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			{/if}
		</Card>
	</main>
</div>

<Modal bind:open={addAccountModalOpen} title="Add Account">
	<div class="space-y-4">
		<div class="grid grid-cols-1 md:grid-cols-2 gap-4">
			<TextInput
				label="Account Code"
				type="text"
				placeholder="e.g., 1000"
				bind:value={newAccount.code}
				required
			/>
			<div>
				<label for="new-account-type" class="block text-sm font-medium text-gray-700 mb-2">
					Account Type <span class="text-red-500">*</span>
				</label>
				<select
					id="new-account-type"
					bind:value={newAccount.type}
					class="w-full px-3.5 py-2.5 border border-gray-300 rounded-md focus:outline-none focus:border-blue-500 focus:ring-4 focus:ring-blue-100"
					required
				>
					{#each accountTypes as type}
						<option value={type}>{type}</option>
					{/each}
				</select>
			</div>
		</div>

		<TextInput
			label="Account Name"
			type="text"
			placeholder="e.g., Cash in Bank"
			bind:value={newAccount.name}
			required
		/>

		<TextInput
			label="Description"
			type="text"
			placeholder="Optional description"
			bind:value={newAccount.description}
		/>

		<TextInput
			label="Currency"
			type="text"
			placeholder="USD"
			bind:value={newAccount.currency}
			required
		/>
	</div>

	{#snippet footer()}
		<Button variant="outline" onclick={() => addAccountModalOpen = false}>
			Cancel
		</Button>
		<Button onclick={handleAddAccount}>
			Create Account
		</Button>
	{/snippet}
</Modal>

<Modal bind:open={editAccountModalOpen} title="Edit Account">
	<div class="space-y-4">
		<div class="grid grid-cols-1 md:grid-cols-2 gap-4">
			<TextInput
				label="Account Code"
				type="text"
				placeholder="e.g., 1000"
				bind:value={editAccount.code}
				required
			/>
			<div>
				<label for="edit-account-type" class="block text-sm font-medium text-gray-700 mb-2">
					Account Type <span class="text-red-500">*</span>
				</label>
				<select
					id="edit-account-type"
					bind:value={editAccount.type}
					class="w-full px-3.5 py-2.5 border border-gray-300 rounded-md focus:outline-none focus:border-blue-500 focus:ring-4 focus:ring-blue-100"
					required
				>
					{#each accountTypes as type}
						<option value={type}>{type}</option>
					{/each}
				</select>
			</div>
		</div>

		<TextInput
			label="Account Name"
			type="text"
			placeholder="e.g., Cash in Bank"
			bind:value={editAccount.name}
			required
		/>

		<TextInput
			label="Description"
			type="text"
			placeholder="Optional description"
			bind:value={editAccount.description}
		/>

		<TextInput
			label="Currency"
			type="text"
			placeholder="USD"
			bind:value={editAccount.currency}
			required
		/>
	</div>

	{#snippet footer()}
		<div class="flex justify-between items-center w-full">
			<Button
				variant="outline"
				onclick={() => handleDeleteAccount(editAccount.id)}
				class="text-red-600 hover:text-red-700 hover:bg-red-50 border-red-300"
			>
				<i class="fas fa-trash mr-2"></i>
				Delete
			</Button>
			<div class="flex gap-3">
				<Button variant="outline" onclick={() => editAccountModalOpen = false}>
					Cancel
				</Button>
				<Button onclick={handleUpdateAccount}>
					Update Account
				</Button>
			</div>
		</div>
	{/snippet}
</Modal>

<Modal bind:open={viewAccountModalOpen} title="Account Details">
	{#if selectedAccount}
		<div class="space-y-4">
			<div class="grid grid-cols-2 gap-4">
				<div>
					<div class="block text-sm font-medium text-gray-700 mb-1">Account Code</div>
					<p class="text-sm text-gray-900">{selectedAccount.code}</p>
				</div>
				<div>
					<div class="block text-sm font-medium text-gray-700 mb-1">Account Type</div>
					<span class="px-2 py-1 inline-flex text-xs leading-5 font-semibold rounded-full {getTypeColor(selectedAccount.type)}">
						{selectedAccount.type}
					</span>
				</div>
			</div>

			<div>
				<div class="block text-sm font-medium text-gray-700 mb-1">Account Name</div>
				<p class="text-sm text-gray-900">{selectedAccount.name}</p>
			</div>

			<div>
				<div class="block text-sm font-medium text-gray-700 mb-1">Description</div>
				<p class="text-sm text-gray-900">{selectedAccount.description || '-'}</p>
			</div>

			<div class="grid grid-cols-2 gap-4">
				<div>
					<div class="block text-sm font-medium text-gray-700 mb-1">Currency</div>
					<p class="text-sm text-gray-900">{selectedAccount.currency}</p>
				</div>
				<div>
					<div class="block text-sm font-medium text-gray-700 mb-1">Status</div>
					<p class="text-sm text-gray-900">{selectedAccount.status}</p>
				</div>
			</div>
		</div>
	{/if}

	{#snippet footer()}
		<Button variant="outline" onclick={() => viewAccountModalOpen = false}>
			Close
		</Button>
	{/snippet}
</Modal>

<Modal bind:open={importResultModalOpen} title="Import Results" closeOnBackdrop={false}>
	{#if importResult}
		<div class="space-y-4">
			<div class="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
				<div class="rounded-md border border-green-200 bg-green-50 p-3">
					<p class="text-green-700">Imported</p>
					<p class="text-xl font-semibold text-green-900">{importResult.success}</p>
				</div>
				<div class="rounded-md border border-red-200 bg-red-50 p-3">
					<p class="text-red-700">Failed</p>
					<p class="text-xl font-semibold text-red-900">{importResult.failed}</p>
				</div>
				<div class="rounded-md border border-blue-200 bg-blue-50 p-3">
					<p class="text-blue-700">Queued for AI</p>
					<p class="text-xl font-semibold text-blue-900">{importResult.queued}</p>
				</div>
				<div class="rounded-md border border-indigo-200 bg-indigo-50 p-3">
					<p class="text-indigo-700">Rows with matches</p>
					<p class="text-xl font-semibold text-indigo-900">{importResult.matchedRows}</p>
				</div>
			</div>

			{#if importResult.errors.length > 0}
				<div class="p-3 bg-red-50 border border-red-200 rounded-md">
					<p class="text-sm font-medium text-red-800 mb-1">Import errors</p>
					<ul class="list-disc list-inside text-xs text-red-700 space-y-0.5">
						{#each importResult.errors.slice(0, 10) as errorMessage}
							<li>{errorMessage}</li>
						{/each}
					</ul>
					{#if importResult.errors.length > 10}
						<p class="text-xs text-red-700 mt-1">... and {importResult.errors.length - 10} more</p>
					{/if}
				</div>
			{/if}

			{#if importAttachmentError}
				<div class="p-3 bg-red-50 border border-red-200 rounded-md">
					<p class="text-sm text-red-600">{importAttachmentError}</p>
				</div>
			{/if}

			{#if importResult.likelyMatches.length === 0}
				<p class="text-sm text-gray-600">
					No pending receipts matched these imported transactions.
				</p>
			{:else}
				<div>
					<h3 class="text-sm font-semibold text-gray-900">Likely receipt matches</h3>
					<p class="text-xs text-gray-500">
						Review the matched pending receipts below and attach the right receipt to the
						imported transaction.
					</p>
				</div>
				<div class="space-y-3">
					{#each importResult.likelyMatches as rowMatch}
						<div class="rounded-md border border-gray-200 p-3 space-y-2">
							<p class="text-sm font-medium text-gray-900">
								Row {rowMatch.rowNumber} · Transaction #{rowMatch.transactionId} ·
								{rowMatch.counterparty || 'Unknown counterparty'} ·
								{formatCents(rowMatch.amountCents)}
								{rowMatch.currency || ''}
							</p>
							<div class="space-y-2">
								{#each rowMatch.likelyMatches as match}
									<div class="rounded border border-gray-100 bg-gray-50 p-3">
										<div class="flex flex-wrap items-start justify-between gap-3">
											<div class="text-sm">
												<p class="font-medium text-gray-900">
													{match.receipt_filename}
													{#if match.item_index > 0}
														(item {match.item_index + 1})
													{/if}
													· {match.extracted.merchant || 'Unknown merchant'}
												</p>
												<p class="text-gray-600">
													{match.extracted.date || 'No date'}
													{#if match.extracted.total_cents !== null}
														· {formatCents(match.extracted.total_cents)}
														{match.extracted.currency || ''}
													{/if}
												</p>
												<p class="text-xs text-gray-500 mt-1">
													Score {match.score} ({match.confidence}) · {match.reasons.join('; ')}
												</p>
												{#if match.mismatches.length > 0}
													<p class="text-xs text-amber-700 mt-1">
														{match.mismatches.join('; ')}
													</p>
												{/if}
											</div>
											{#if attachedItemIds.includes(match.item_id)}
												<span class="inline-flex px-2 py-1 rounded text-xs font-medium bg-green-100 text-green-800">
													Attached
												</span>
											{:else}
												<Button
													variant="primary"
													size="small"
													disabled={attachingKey === `${rowMatch.transactionId}-${match.item_id}`}
													onclick={() => handleAttachLikelyMatch(rowMatch.transactionId, match)}
												>
													{attachingKey === `${rowMatch.transactionId}-${match.item_id}`
														? 'Attaching...'
														: 'Attach to this transaction'}
												</Button>
											{/if}
										</div>
									</div>
								{/each}
							</div>
						</div>
					{/each}
				</div>
			{/if}
		</div>
	{/if}

	{#snippet footer()}
		<Button variant="outline" onclick={() => (importResultModalOpen = false)}>
			Close
		</Button>
	{/snippet}
</Modal>

<CsvImportModal
	bind:open={importModalOpen}
	accountId={selectedAccount?.id}
	accountName={selectedAccount?.name}
	accountCurrency={selectedAccount?.currency}
	onimport={handleImport}
	onpdfimport={handlePdfImport}
/>
