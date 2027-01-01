<script lang="ts">
	import Navigation from '$lib/components/Navigation.svelte';
	import Card from '$lib/components/Card.svelte';
	import Button from '$lib/components/Button.svelte';
	import Modal from '$lib/components/Modal.svelte';
	import TextInput from '$lib/components/TextInput.svelte';
	import { suggestReceiptAccountId } from '$lib/utils/receiptAccount';
	import { onMount } from 'svelte';

	interface Account {
		id: number;
		name: string;
		code: string;
		currency: string;
	}

	interface ExtractedReceipt {
		merchant: string | null;
		date: string | null;
		total_cents: number | null;
		currency: string | null;
		line_items: Array<{ description: string; amount_cents: number }>;
		tip_cents: number | null;
		tax_cents: number | null;
		payment_last4: string | null;
		reference: string | null;
		confidence: number;
	}

	interface ReceiptMatch {
		transaction: {
			id: number;
			transaction_date: string;
			account_id: number;
			account: Account;
			counterparty: string | null;
			total_cents: number;
			receipt_currency: string | null;
			receipt_total_cents: number | null;
			reference: string | null;
			memo: string | null;
			lines?: Array<{ id: number; description: string | null; amount_cents: number }>;
			tags?: Array<{ id: number; name: string }>;
		};
		score: number;
		confidence: 'high' | 'medium' | 'low';
		reasons: string[];
		mismatches: string[];
		has_attachment: boolean;
	}

	interface ReceiptItem {
		id: number;
		index: number;
		status: 'pending' | 'confirmed';
		extracted: ExtractedReceipt | null;
		matches: ReceiptMatch[] | null;
		matchedTransactionId: number | null;
	}

	interface Receipt {
		id: number;
		filename: string;
		mimeType: string;
		fileSize: number;
		status: 'uploaded' | 'analyzed' | 'confirmed' | 'failed';
		items: ReceiptItem[];
		error: string | null;
		createdAt: string;
		updatedAt: string;
	}

	let receipts = $state<Receipt[]>([]);
	let accounts = $state<Account[]>([]);
	let loading = $state(true);
	let uploading = $state(false);
	let analyzingIds = $state<number[]>([]);
	let pageError = $state('');

	function normalizeReceipt(raw: any): Receipt {
		return {
			...raw,
			items: Array.isArray(raw?.items)
				? raw.items.map((item: any, index: number) => ({
						id: item.id,
						index: typeof item.index === 'number' ? item.index : index,
						status: item.status === 'confirmed' ? 'confirmed' : 'pending',
						extracted: item.extracted ?? null,
						matches: Array.isArray(item.matches) ? item.matches : [],
						matchedTransactionId: item.matchedTransactionId ?? null
					}))
				: []
		};
	}

	let createModalOpen = $state(false);
	let modalReceipt = $state<Receipt | null>(null);
	let modalItem = $state<ReceiptItem | null>(null);
	let creating = $state(false);
	let createError = $state('');
	let partialFailure = $state<{ message: string; transactionId: number; itemId: number } | null>(null);

	let createForm = $state({
		accountId: '',
		date: '',
		counterparty: '',
		total: '',
		receiptCurrency: '',
		receiptTotal: '',
		reference: '',
		memo: '',
		lines: [] as Array<{ description: string; amount: string }>
	});

	function getAuthHeaders(includeJson = true): HeadersInit {
		const token = localStorage.getItem('auth_token');
		return {
			...(includeJson ? { 'Content-Type': 'application/json' } : {}),
			...(token ? { Authorization: `Bearer ${token}` } : {})
		};
	}

	onMount(async () => {
		await Promise.all([loadAccounts(), loadReceipts()]);
		loading = false;
	});

	async function loadReceipts() {
		try {
			const response = await fetch('/api/receipts', { headers: getAuthHeaders() });
			const body = await response.json();
			if (!response.ok) {
				pageError = body.error?.message || 'Failed to load receipts';
				return;
			}
			receipts = (body.data || []).map(normalizeReceipt);
		} catch (error) {
			console.error('Failed to load receipts:', error);
			pageError = 'Failed to load receipts';
		}
	}

	async function loadAccounts() {
		try {
			const response = await fetch('/api/accounts?status=active&limit=1000', {
				headers: getAuthHeaders()
			});
			const body = await response.json();
			if (response.ok) accounts = body.data || [];
		} catch (error) {
			console.error('Failed to load accounts:', error);
		}
	}

	async function uploadSingleFile(file: File): Promise<Receipt | null> {
		const formData = new FormData();
		formData.append('file', file);
		const response = await fetch('/api/receipts', {
			method: 'POST',
			headers: getAuthHeaders(false),
			body: formData
		});
		const body = await response.json();
		if (!response.ok) {
			pageError = body.error?.message || `Failed to upload ${file.name}`;
			return null;
		}
		const uploaded = normalizeReceipt(body.data);
		receipts = [uploaded, ...receipts];
		return uploaded;
	}

	async function handleUpload(event: Event) {
		const input = event.target as HTMLInputElement;
		const files = Array.from(input.files ?? []);
		if (files.length === 0) return;
		uploading = true;
		pageError = '';
		try {
			const analysisPromises: Promise<void>[] = [];
			for (const file of files) {
				const uploaded = await uploadSingleFile(file);
				// Start analyzing immediately as soon as each file is uploaded.
				if (uploaded) analysisPromises.push(analyzeReceipt(uploaded.id));
			}
			await Promise.all(analysisPromises);
		} catch (error) {
			console.error('Failed to upload receipt:', error);
			pageError = 'Failed to upload receipt';
		} finally {
			uploading = false;
			input.value = '';
		}
	}

	async function analyzeReceipt(id: number) {
		if (!analyzingIds.includes(id)) analyzingIds = [...analyzingIds, id];
		pageError = '';
		try {
			const response = await fetch(`/api/receipts/${id}/analyze`, {
				method: 'POST',
				headers: getAuthHeaders()
			});
			const body = await response.json();
			if (!response.ok) {
				pageError = body.error?.message || 'Failed to analyze receipt';
				await loadReceipts();
				return;
			}
			updateReceipt(normalizeReceipt(body.data));
			// Reload from the server so extracted items and matches are always in sync.
			await loadReceipts();
		} catch (error) {
			console.error('Failed to analyze receipt:', error);
			pageError = 'Failed to analyze receipt';
			await loadReceipts();
		} finally {
			analyzingIds = analyzingIds.filter((currentId) => currentId !== id);
		}
	}

	function updateReceipt(receipt: Receipt) {
		const normalized = normalizeReceipt(receipt);
		receipts = receipts.map((item) => (item.id === normalized.id ? normalized : item));
	}

	async function attachReceipt(receiptId: number, transactionId: number, itemId?: number) {
		pageError = '';
		try {
			const response = await fetch(`/api/receipts/${receiptId}/confirm`, {
				method: 'POST',
				headers: getAuthHeaders(),
				body: JSON.stringify({ transaction_id: transactionId, item_id: itemId })
			});
			const body = await response.json();
			if (!response.ok) {
				pageError = body.error?.message || 'Failed to attach receipt';
				return false;
			}
			updateReceipt(body.data);
			return true;
		} catch (error) {
			console.error('Failed to attach receipt:', error);
			pageError = 'Failed to attach receipt';
			return false;
		}
	}

	async function handleAttach(receiptId: number, transactionId: number, itemId?: number) {
		const ok = await attachReceipt(receiptId, transactionId, itemId);
		if (ok) {
			createModalOpen = false;
			partialFailure = null;
		}
	}

	async function handleDelete(receipt: Receipt) {
		if (!window.confirm(`Delete receipt ${receipt.filename}?`)) return;
		pageError = '';
		try {
			const response = await fetch(`/api/receipts/${receipt.id}`, {
				method: 'DELETE',
				headers: getAuthHeaders()
			});
			const body = await response.json();
			if (!response.ok) {
				pageError = body.error?.message || 'Failed to delete receipt';
				return;
			}
			receipts = receipts.filter((item) => item.id !== receipt.id);
		} catch (error) {
			console.error('Failed to delete receipt:', error);
			pageError = 'Failed to delete receipt';
		}
	}

	async function viewReceiptFile(id: number) {
		// Open the tab synchronously in the click gesture so popup blockers allow it,
		// then load the authenticated receipt into that tab.
		const receiptWindow = window.open('', '_blank');
		try {
			const response = await fetch(`/api/receipts/${id}/file`, {
				headers: getAuthHeaders(false)
			});
			if (!response.ok) {
				receiptWindow?.close();
				alert('Failed to load receipt file');
				return;
			}
			const blob = await response.blob();
			const url = URL.createObjectURL(blob);
			if (receiptWindow) {
				receiptWindow.location.href = url;
			} else {
				window.open(url, '_blank');
			}
			setTimeout(() => URL.revokeObjectURL(url), 60_000);
		} catch (error) {
			receiptWindow?.close();
			console.error('Failed to view receipt file:', error);
			alert('Failed to load receipt file');
		}
	}

	function openCreateModal(receipt: Receipt, item: ReceiptItem) {
		modalReceipt = receipt;
		modalItem = item;
		createError = '';
		partialFailure = null;
		const extracted = item.extracted;
		const totalCents = extracted?.total_cents ?? 0;
		const totalValue = (totalCents / 100).toFixed(2);
		const items = extracted?.line_items ?? [];
		const itemsSum = items.reduce((sum, item) => sum + item.amount_cents, 0);
		const lines =
			items.length > 0 && itemsSum === totalCents
				? items.map((item) => ({
						description: item.description,
						amount: (item.amount_cents / 100).toFixed(2)
					}))
				: [
						{
							description: extracted?.merchant || 'Receipt',
							amount: totalValue
						}
					];

		const suggestedAccountId = suggestReceiptAccountId(item, accounts);
		createForm = {
			accountId: suggestedAccountId !== null ? String(suggestedAccountId) : '',
			date: extracted?.date || new Date().toISOString().slice(0, 10),
			counterparty: extracted?.merchant || '',
			total: totalValue,
			receiptCurrency: extracted?.currency || '',
			receiptTotal: totalValue,
			reference: extracted?.reference || '',
			memo: '',
			lines: lines.length > 0 ? lines : [{ description: 'Receipt', amount: '0.00' }]
		};
		if (suggestedAccountId !== null) handleAccountChange();
		createModalOpen = true;
	}

	function handleAccountChange() {
		const account = accounts.find((item) => String(item.id) === createForm.accountId);
		const extracted = modalItem?.extracted;
		if (!account || !extracted) return;
		const receiptTotal = extracted.total_cents !== null ? (extracted.total_cents / 100).toFixed(2) : '';
		const receiptCurrency = extracted.currency?.toUpperCase() || '';
		if (!receiptCurrency) {
			createForm.receiptCurrency = '';
			createForm.receiptTotal = '';
			createForm.total = receiptTotal;
		} else if (account.currency.toUpperCase() === receiptCurrency) {
			createForm.total = receiptTotal;
			createForm.receiptCurrency = '';
			createForm.receiptTotal = receiptTotal;
		} else {
			createForm.receiptCurrency = receiptCurrency;
			createForm.receiptTotal = receiptTotal;
			if (createForm.total === receiptTotal) createForm.total = '';
		}
	}

	function addFormLine() {
		createForm.lines = [...createForm.lines, { description: '', amount: '0.00' }];
	}

	function removeFormLine(index: number) {
		if (createForm.lines.length <= 1) return;
		createForm.lines = createForm.lines.filter((_, i) => i !== index);
	}

	async function submitCreateTransaction() {
		if (!modalReceipt || !modalItem) return;
		createError = '';
		partialFailure = null;
		if (!createForm.accountId) {
			createError = 'Please select an account';
			return;
		}
		const totalCents = Math.round(parseFloat(createForm.total || '0') * 100);
		if (!Number.isFinite(totalCents) || totalCents <= 0) {
			createError = 'Please enter a valid amount in the account currency';
			return;
		}
		const hasMulti =
			createForm.receiptCurrency.trim().length > 0 && parseFloat(createForm.receiptTotal || '0') > 0;
		const receiptTotalCents = hasMulti
			? Math.round(parseFloat(createForm.receiptTotal) * 100)
			: null;
		const exchangeRate =
			hasMulti && receiptTotalCents !== null && totalCents > 0
				? Math.round((receiptTotalCents / totalCents) * 1000)
				: null;

		creating = true;
		try {
			const response = await fetch(`/api/receipts/${modalReceipt.id}/create-transaction`, {
				method: 'POST',
				headers: getAuthHeaders(),
				body: JSON.stringify({
					item_id: modalItem.id,
					transaction_date: `${createForm.date}T00:00:00.000Z`,
					account_id: Number(createForm.accountId),
					counterparty: createForm.counterparty || null,
					total_cents: totalCents,
					receipt_currency: hasMulti ? createForm.receiptCurrency.trim().toUpperCase() : null,
					receipt_total_cents: receiptTotalCents,
					exchange_rate_thousandths: exchangeRate,
					reference: createForm.reference || null,
					memo: createForm.memo || null,
					status: 'posted',
					lines: createForm.lines.map((line) => ({
						description: line.description || null,
						amount_cents: Math.round(parseFloat(line.amount || '0') * 100),
						category_id: null
					}))
				})
			});
			const body = await response.json();
			if (!response.ok) {
				if (body.error?.code === 'RECEIPT_ATTACH_FAILED' && body.error?.details?.transaction_id) {
					partialFailure = {
						message: body.error.message,
						transactionId: body.error.details.transaction_id,
						itemId: modalItem.id
					};
					await loadReceipts();
				} else {
					createError = body.error?.message || 'Failed to create transaction';
				}
				return;
			}
			updateReceipt(body.data.receipt);
			createModalOpen = false;
		} catch (error) {
			console.error('Failed to create transaction from receipt:', error);
			createError = 'Failed to create transaction from receipt';
		} finally {
			creating = false;
		}
	}

	function formatCurrency(cents: number): string {
		return (cents / 100).toFixed(2);
	}

	function formatDate(value: string): string {
		return new Date(value).toLocaleDateString('en-US', {
			year: 'numeric',
			month: 'short',
			day: 'numeric'
		});
	}

	function displayStatus(receipt: Receipt): string {
		return analyzingIds.includes(receipt.id) ? 'analyzing' : receipt.status;
	}

	function statusClass(status: string): string {
		if (status === 'confirmed') return 'bg-green-100 text-green-800';
		if (status === 'analyzed') return 'bg-blue-100 text-blue-800';
		if (status === 'analyzing') return 'bg-indigo-100 text-indigo-800';
		if (status === 'failed') return 'bg-red-100 text-red-800';
		return 'bg-gray-100 text-gray-700';
	}
</script>

<svelte:head>
	<title>Receipts - Accounting App</title>
</svelte:head>

<div class="min-h-screen bg-gray-50">
	<Navigation />

	<main class="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
		<div class="mb-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
			<div>
				<h1 class="text-3xl font-bold text-gray-900">Receipts</h1>
				<p class="mt-1 text-sm text-gray-600">
					Upload receipt images or PDFs (including multi-receipt PDF batches) to extract details and find matching transactions.
				</p>
			</div>
			<label
				class="inline-flex items-center justify-center font-medium rounded-md border px-4 py-2.5 text-base cursor-pointer transition-all {uploading
					? 'opacity-50 cursor-not-allowed bg-blue-600 text-white border-transparent'
					: 'bg-blue-600 text-white border-transparent hover:bg-blue-700'}"
			>
				{uploading || analyzingIds.length > 0 ? 'Processing...' : 'Upload Receipt'}
				<input
					type="file"
					accept="image/jpeg,image/png,image/webp,application/pdf"
					class="hidden"
					multiple
					disabled={uploading}
					onchange={handleUpload}
				/>
			</label>
		</div>

		{#if pageError}
			<div class="mb-4 p-4 bg-red-50 border border-red-200 rounded-md">
				<p class="text-sm text-red-600">{pageError}</p>
			</div>
		{/if}

		{#if loading}
			<div class="text-center py-12">
				<div class="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
				<p class="mt-2 text-sm text-gray-600">Loading receipts...</p>
			</div>
		{:else if receipts.length === 0}
			<Card title="No receipts yet">
				<p class="text-sm text-gray-600">
					Upload a receipt image (JPEG, PNG, or WebP) or PDF to extract its details and find matching
					transactions.
				</p>
			</Card>
		{:else}
			<div class="space-y-5">
				{#each receipts as receipt}
					<Card>
						<div class="space-y-4">
							<div class="flex flex-wrap items-start justify-between gap-3">
								<div>
									<div class="flex items-center gap-2 flex-wrap">
										<h2 class="text-lg font-semibold text-gray-900">{receipt.filename}</h2>
										<span class="inline-flex px-2 py-0.5 rounded text-xs font-medium {statusClass(displayStatus(receipt))}">
											{displayStatus(receipt)}
										</span>
									</div>
									<p class="text-xs text-gray-500 mt-1">
										Uploaded {formatDate(receipt.createdAt)}
										{#if receipt.items.length > 0}
											· {receipt.items.filter((item) => item.status === 'confirmed').length}/{receipt.items.length}
											receipt{receipt.items.length === 1 ? '' : 's'} linked
										{/if}
									</p>
								</div>
								<div class="flex flex-wrap gap-2">
									<Button variant="outline" size="small" onclick={() => viewReceiptFile(receipt.id)}>
										View
									</Button>
									{#if receipt.status !== 'confirmed'}
										<Button
											variant="outline"
											size="small"
											disabled={analyzingIds.includes(receipt.id)}
											onclick={() => analyzeReceipt(receipt.id)}
										>
											{analyzingIds.includes(receipt.id) ? 'Analyzing...' : 'Analyze'}
										</Button>
									{/if}
									<Button variant="danger" size="small" onclick={() => handleDelete(receipt)}>
										Delete
									</Button>
								</div>
							</div>

							{#if receipt.error}
								<div class="p-3 bg-red-50 border border-red-200 rounded-md">
									<p class="text-sm text-red-600">{receipt.error}</p>
								</div>
							{/if}

							{#if receipt.items && receipt.items.length > 0}
								<div class="space-y-4">
									{#each receipt.items as receiptItem, itemIndex}
										<div class="border border-gray-200 rounded-md p-4 space-y-3">
											<div class="flex flex-wrap items-center justify-between gap-2">
												<div class="flex items-center gap-2">
													<h3 class="text-sm font-semibold text-gray-900">
														{receipt.items.length > 1
															? `Receipt ${itemIndex + 1} of ${receipt.items.length}`
															: 'Extracted Receipt'}
													</h3>
													{#if receiptItem.status === 'confirmed'}
														<span class="inline-flex px-2 py-0.5 rounded text-xs font-medium bg-green-100 text-green-800">
															linked{receiptItem.matchedTransactionId
																? ` to transaction #${receiptItem.matchedTransactionId}`
																: ''}
														</span>
													{/if}
												</div>
											</div>

											{#if receiptItem.extracted}
												{@const extracted = receiptItem.extracted}
												<div class="grid grid-cols-1 sm:grid-cols-2 gap-3 rounded-md border border-gray-200 bg-gray-50 p-4 text-sm">
													<div>
														<span class="text-gray-500">Merchant:</span>
														<span class="text-gray-900 font-medium">{extracted.merchant || '-'}</span>
													</div>
													<div>
														<span class="text-gray-500">Date:</span>
														<span class="text-gray-900">{extracted.date || '-'}</span>
													</div>
													<div>
														<span class="text-gray-500">Total:</span>
														<span class="text-gray-900 font-medium">
															{extracted.total_cents !== null
																? `${formatCurrency(extracted.total_cents)} ${extracted.currency || ''}`
																: '-'}
														</span>
													</div>
													<div>
														<span class="text-gray-500">Card last-4:</span>
														<span class="text-gray-900">{extracted.payment_last4 || '-'}</span>
													</div>
													{#if extracted.line_items.length > 0}
														<div class="sm:col-span-2">
															<span class="text-gray-500">Line items:</span>
															<ul class="mt-1 list-disc list-inside text-gray-800">
																{#each extracted.line_items as lineItem}
																	<li>{lineItem.description} — {formatCurrency(lineItem.amount_cents)}</li>
																{/each}
															</ul>
														</div>
													{/if}
												</div>

												{#if receiptItem.status !== 'confirmed'}
													<div>
														<h4 class="text-sm font-semibold text-gray-900 mb-2">Possible matching transactions</h4>
														{#if receiptItem.matches && receiptItem.matches.length > 0}
															<div class="space-y-2">
																{#each receiptItem.matches as match}
																	<div class="border border-gray-200 rounded-md p-3">
																		<div class="flex flex-wrap items-start justify-between gap-3">
																			<div class="text-sm">
																				<p class="font-medium text-gray-900">
																					#{match.transaction.id} · {match.transaction.counterparty || 'Unknown counterparty'}
																				</p>
																				<p class="text-gray-600">
																					{formatDate(match.transaction.transaction_date)} · {match.transaction.account.name}
																					(***{match.transaction.account.code}) ·
																					{formatCurrency(match.transaction.total_cents)}
																					{match.transaction.receipt_currency
																						? ` / ${formatCurrency(match.transaction.receipt_total_cents || 0)} ${match.transaction.receipt_currency}`
																						: ''}
																				</p>
																				<p class="text-xs text-gray-500 mt-1">
																					Score {match.score} ({match.confidence}) · {match.reasons.join('; ')}
																				</p>
																				{#if match.mismatches.length > 0}
																					<p class="text-xs text-amber-700 mt-1">
																						{match.mismatches.join('; ')}
																					</p>
																				{/if}
																				{#if match.has_attachment}
																					<p class="text-xs text-amber-700 mt-1">Already has an attachment</p>
																				{/if}
																			</div>
																			<Button
																				variant="primary"
																				size="small"
																				onclick={() =>
																					handleAttach(receipt.id, match.transaction.id, receiptItem.id)}
																			>
																				Attach to this transaction
																			</Button>
																		</div>
																	</div>
																{/each}
															</div>
														{:else}
															<p class="text-sm text-gray-600">
																No likely matching transactions found.
															</p>
														{/if}
													</div>

													<div class="pt-1">
														<Button
															variant="outline"
															onclick={() => openCreateModal(receipt, receiptItem)}
														>
															Create new transaction from receipt
														</Button>
													</div>
												{/if}
											{/if}
										</div>
									{/each}
								</div>
							{/if}

							{#if analyzingIds.includes(receipt.id)}
								<div class="flex items-center gap-3 rounded-md border border-indigo-200 bg-indigo-50 p-4">
									<div class="inline-block animate-spin rounded-full h-5 w-5 border-b-2 border-indigo-600"></div>
									<p class="text-sm text-indigo-800">
										Analyzing receipt{receipt.items.length > 0 ? 's' : ''} and finding matching transactions...
									</p>
								</div>
							{:else if receipt.status === 'uploaded'}
								<p class="text-sm text-gray-600">Not analyzed yet. Click Analyze to read the receipt.</p>
							{:else if receipt.status === 'analyzed' && receipt.items.length === 0}
								<p class="text-sm text-gray-600">No receipts could be extracted from this file.</p>
							{/if}
						</div>
					</Card>
				{/each}
			</div>
		{/if}
	</main>
</div>

<Modal bind:open={createModalOpen} title="Create Transaction from Receipt">
	{#snippet children()}
		<div class="space-y-4">
			{#if createError}
				<div class="p-3 bg-red-50 border border-red-200 rounded-md">
					<p class="text-sm text-red-600">{createError}</p>
				</div>
			{/if}
			{#if partialFailure}
				<div class="p-3 bg-amber-50 border border-amber-200 rounded-md space-y-2">
					<p class="text-sm text-amber-800">{partialFailure.message}</p>
					{#if modalReceipt}
						<Button
							variant="outline"
							size="small"
							onclick={() =>
								handleAttach(
									modalReceipt!.id,
									partialFailure!.transactionId,
									partialFailure!.itemId
								)}
						>
							Retry attaching receipt to transaction #{partialFailure.transactionId}
						</Button>
					{/if}
				</div>
			{/if}

			{#if modalReceipt}
				<div class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-gray-200 bg-gray-50 px-3 py-2">
					<p class="text-sm text-gray-700">
						Receipt:
						<span class="font-medium">{modalReceipt.filename}</span>
						{#if modalItem && modalReceipt.items.length > 1}
							· item {(modalItem.index ?? 0) + 1} of {modalReceipt.items.length}
						{/if}
					</p>
					<Button
						variant="outline"
						size="small"
						onclick={() => viewReceiptFile(modalReceipt!.id)}
					>
						<i class="fas fa-external-link-alt mr-2"></i>
						View Receipt
					</Button>
				</div>
			{/if}

			<div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
				<TextInput label="Date" type="date" bind:value={createForm.date} required />
				<div class="flex flex-col gap-2 w-full">
					<label class="text-sm font-medium text-gray-700" for="receipt-account-select">Account</label>
					<select
						id="receipt-account-select"
						class="px-3.5 py-2.5 border border-gray-300 rounded-md text-sm bg-white focus:outline-none focus:border-blue-500 focus:ring-4 focus:ring-blue-100"
						bind:value={createForm.accountId}
						onchange={handleAccountChange}
					>
						<option value="">-- Select Account --</option>
						{#each accounts as account}
							<option value={String(account.id)}>
								{account.code} - {account.name} ({account.currency})
							</option>
						{/each}
					</select>
				</div>
			</div>

			<div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
				<TextInput label="Counterparty" bind:value={createForm.counterparty} />
				<TextInput label="Reference" bind:value={createForm.reference} />
			</div>

			<div class="grid grid-cols-1 sm:grid-cols-3 gap-4">
				<TextInput label="Total (account currency)" type="number" step="0.01" bind:value={createForm.total} required />
				<TextInput label="Receipt currency (if different)" bind:value={createForm.receiptCurrency} placeholder="e.g. MXN" />
				<TextInput label="Receipt total" type="number" step="0.01" bind:value={createForm.receiptTotal} />
			</div>

			{#if createForm.receiptCurrency && parseFloat(createForm.total || '0') > 0 && parseFloat(createForm.receiptTotal || '0') > 0}
				<p class="text-xs text-gray-600">
					Exchange rate: {(
						parseFloat(createForm.receiptTotal) / parseFloat(createForm.total)
					).toFixed(6)}
					{createForm.receiptCurrency.toUpperCase()} per account currency
				</p>
			{/if}

			<TextInput label="Memo" bind:value={createForm.memo} />

			<div class="space-y-2">
				<div class="flex items-center justify-between">
					<span class="text-sm font-medium text-gray-700">Line items</span>
					<Button variant="outline" size="small" onclick={addFormLine}>Add Line</Button>
				</div>
				{#each createForm.lines as line, index}
					<div class="flex flex-col sm:flex-row gap-2 items-start sm:items-end">
						<input
							type="text"
							class="flex-1 w-full px-3 py-2 border border-gray-300 rounded-md text-sm"
							placeholder="Description"
							bind:value={line.description}
						/>
						<input
							type="number"
							step="0.01"
							class="w-full sm:w-36 px-3 py-2 border border-gray-300 rounded-md text-sm"
							placeholder="Amount"
							bind:value={line.amount}
						/>
						{#if createForm.lines.length > 1}
							<button
								type="button"
								class="px-2 py-2 text-red-500 hover:text-red-700"
								onclick={() => removeFormLine(index)}
								title="Remove line"
							>
								<i class="fas fa-trash"></i>
							</button>
						{/if}
					</div>
				{/each}
				<p class="text-xs text-gray-500">
					Line amounts use the receipt currency when a different receipt currency is set; otherwise
					they use the account currency and must sum to the total.
				</p>
			</div>

			<div class="flex justify-end gap-3">
				<Button variant="outline" onclick={() => (createModalOpen = false)}>Cancel</Button>
				<Button disabled={creating} onclick={submitCreateTransaction}>
					{creating ? 'Creating...' : 'Create Transaction'}
				</Button>
			</div>
		</div>
	{/snippet}
</Modal>
