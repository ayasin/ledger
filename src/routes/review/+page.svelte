<script lang="ts">
	import Navigation from '$lib/components/Navigation.svelte';
	import Card from '$lib/components/Card.svelte';
	import Button from '$lib/components/Button.svelte';
	import TransactionEditModal from '$lib/components/TransactionEditModal.svelte';
	import { confirm } from '$lib/stores/confirmationStore';
	import { onMount, onDestroy } from 'svelte';

	interface Suggestion {
		key: string;
		type: 'category' | 'tag' | 'new_tag' | 'multi_currency' | 'fee_link';
		status: 'pending' | 'applied' | 'rejected';
		confidence: number;
		rationale: string;
		line_id?: number;
		category_id?: number;
		category_name?: string;
		tag_id?: number;
		tag_name?: string;
		name?: string;
		receipt_currency?: string;
		exchange_rate_thousandths?: number;
		receipt_total_cents?: number;
		estimated?: boolean;
		applies_to_transaction_id?: number | null;
		target_transaction?: {
			id: number;
			date: string;
			account_id: number;
			counterparty: string | null;
			total_cents: number;
		};
	}

	interface Review {
		id: number;
		transactionId: number;
		status: 'pending' | 'processing' | 'complete' | 'failed';
		model: string | null;
		error: string | null;
		approvedAt?: string | null;
		suggestions: { version: number; model: string | null; suggestions: Suggestion[] } | null;
		transaction: {
			id: number;
			date: string;
			account_id: number;
			counterparty: string | null;
			total_cents: number;
			receipt_currency: string | null;
			receipt_total_cents: number | null;
			lines: Array<{
				id: number;
				description: string | null;
				amount_cents: number;
				category_id: number | null;
			}>;
			tags: Array<{ id: number; name: string; color: string | null }>;
		} | null;
	}

	interface QueueStatus {
		pending: number;
		processing: number;
		complete: number;
		failed: number;
	}

	interface Account {
		id: number;
		code: string;
		name: string;
		type: string;
		currency: string;
		displayName?: string;
	}

	interface Category {
		id: number;
		name: string;
		type: string | null;
		parent_id: number | null;
	}

	interface Tag {
		id: number;
		name: string;
		color: string | null;
	}

	let reviews = $state<Review[]>([]);
	let status = $state<QueueStatus>({ pending: 0, processing: 0, complete: 0, failed: 0 });
	let loading = $state(true);
	let busy = $state(false);
	let error = $state('');
	let pollTimer: ReturnType<typeof setInterval> | null = null;
	let accounts = $state<Account[]>([]);
	let categories = $state<Category[]>([]);
	let tags = $state<Tag[]>([]);
	let manualEditOpen = $state(false);
	let manualEditReview = $state<Review | null>(null);

	function getAuthHeaders(): HeadersInit {
		const token = localStorage.getItem('auth_token');
		return {
			'Content-Type': 'application/json',
			...(token ? { Authorization: `Bearer ${token}` } : {})
		};
	}

	onMount(async () => {
		await Promise.all([loadAll(), loadLookups()]);
		loading = false;
		pollTimer = setInterval(async () => {
			if (status.pending > 0 || status.processing > 0) await loadAll();
		}, 3000);
	});

	onDestroy(() => {
		if (pollTimer) clearInterval(pollTimer);
	});

	async function loadAll() {
		try {
			const [reviewsResponse, statusResponse] = await Promise.all([
				fetch('/api/ai/reviews', { headers: getAuthHeaders() }),
				fetch('/api/ai/enrichment/status', { headers: getAuthHeaders() })
			]);
			const reviewsBody = await reviewsResponse.json();
			const statusBody = await statusResponse.json();
			if (!reviewsResponse.ok) {
				error = reviewsBody.error?.message || 'Failed to load reviews';
				return;
			}
			reviews = reviewsBody.data || [];
			if (statusResponse.ok) status = statusBody.data;
		} catch (err) {
			console.error('Failed to load AI reviews:', err);
			error = 'Failed to load AI reviews';
		}
	}

	async function loadLookups() {
		try {
			const [accountsResponse, categoriesResponse, tagsResponse] = await Promise.all([
				fetch('/api/accounts?limit=1000', { headers: getAuthHeaders() }),
				fetch('/api/categories?limit=1000', { headers: getAuthHeaders() }),
				fetch('/api/tags?limit=1000', { headers: getAuthHeaders() })
			]);
			const accountsBody = await accountsResponse.json();
			const categoriesBody = await categoriesResponse.json();
			const tagsBody = await tagsResponse.json();
			if (accountsResponse.ok && accountsBody.data) {
				accounts = accountsBody.data.map((account: Account) => ({
					...account,
					displayName: `${account.code} - ${account.name}`
				}));
			}
			if (categoriesResponse.ok && categoriesBody.data) {
				categories = categoriesBody.data;
			}
			if (tagsResponse.ok && tagsBody.data) {
				tags = tagsBody.data;
			}
		} catch (err) {
			console.error('Failed to load review lookups:', err);
		}
	}

	async function createCategory(name: string): Promise<Category> {
		const response = await fetch('/api/categories', {
			method: 'POST',
			headers: getAuthHeaders(),
			body: JSON.stringify({ name, status: 'active' })
		});
		const body = await response.json();
		if (!response.ok) {
			throw new Error(body.error?.message || 'Failed to create category');
		}
		categories = [...categories, body.data];
		return body.data;
	}

	async function createTag(name: string): Promise<Tag> {
		const response = await fetch('/api/tags', {
			method: 'POST',
			headers: getAuthHeaders(),
			body: JSON.stringify({ name, color: null })
		});
		const body = await response.json();
		if (!response.ok) {
			throw new Error(body.error?.message || 'Failed to create tag');
		}
		tags = [...tags, body.data];
		return body.data;
	}

	function openManualEdit(review: Review) {
		if (!review.transaction) return;
		manualEditReview = review;
		manualEditOpen = true;
	}

	async function handleManualSaved(action: 'saved' | 'deleted') {
		const review = manualEditReview;
		if (review && action === 'saved') {
			const keysToDismiss = pendingSuggestions(review)
				.filter((suggestion) => suggestion.type !== 'fee_link')
				.map((suggestion) => suggestion.key);
			if (keysToDismiss.length > 0) {
				try {
					await fetch(`/api/ai/reviews/${review.id}/reject`, {
						method: 'POST',
						headers: getAuthHeaders(),
						body: JSON.stringify({ keys: keysToDismiss })
					});
				} catch (err) {
					console.error('Failed to dismiss suggestions after manual edit:', err);
				}
			}
		}
		await loadAll();
	}

	async function approveReview(review: Review) {
		busy = true;
		error = '';
		try {
			const response = await fetch(`/api/ai/reviews/${review.id}/approve`, {
				method: 'POST',
				headers: getAuthHeaders()
			});
			const body = await response.json();
			if (!response.ok) {
				error = body.error?.message || 'Failed to approve transaction';
				return;
			}
			await loadAll();
		} catch (err) {
			console.error('Failed to approve review:', err);
			error = 'Failed to approve transaction';
		} finally {
			busy = false;
		}
	}

	async function approveAll() {
		if (reviews.length === 0) return;
		const confirmed = await confirm(
			`Approve all ${reviews.length} transaction${reviews.length === 1 ? '' : 's'} waiting for review? Pending suggestions will be dismissed.`,
			{
				title: 'Approve All',
				confirmText: 'Approve All',
				cancelText: 'Cancel',
				variant: 'info'
			}
		);
		if (!confirmed) return;
		busy = true;
		error = '';
		try {
			const response = await fetch('/api/ai/reviews/approve-all', {
				method: 'POST',
				headers: getAuthHeaders()
			});
			const body = await response.json();
			if (!response.ok) {
				error = body.error?.message || 'Failed to approve transactions';
				return;
			}
			await loadAll();
		} catch (err) {
			console.error('Failed to approve all reviews:', err);
			error = 'Failed to approve transactions';
		} finally {
			busy = false;
		}
	}

	async function processPending() {
		busy = true;
		error = '';
		try {
			const response = await fetch('/api/ai/enrichment/process', {
				method: 'POST',
				headers: getAuthHeaders()
			});
			const body = await response.json();
			if (!response.ok) {
				error = body.error?.message || 'Failed to start processing';
				return;
			}
			await loadAll();
		} catch (err) {
			console.error('Failed to process enrichment queue:', err);
			error = 'Failed to start processing';
		} finally {
			busy = false;
		}
	}

	async function accept(review: Review, keys?: string[], applyAll = false) {
		busy = true;
		error = '';
		try {
			const response = await fetch(`/api/ai/reviews/${review.id}/accept`, {
				method: 'POST',
				headers: getAuthHeaders(),
				body: JSON.stringify({ keys, apply_all: applyAll })
			});
			const body = await response.json();
			if (!response.ok) {
				error = body.error?.message || 'Failed to accept suggestion';
				return;
			}
			await loadAll();
		} catch (err) {
			console.error('Failed to accept suggestion:', err);
			error = 'Failed to accept suggestion';
		} finally {
			busy = false;
		}
	}

	async function reject(review: Review, keys?: string[], rejectAll = false) {
		busy = true;
		error = '';
		try {
			const response = await fetch(`/api/ai/reviews/${review.id}/reject`, {
				method: 'POST',
				headers: getAuthHeaders(),
				body: JSON.stringify({ keys, reject_all: rejectAll })
			});
			const body = await response.json();
			if (!response.ok) {
				error = body.error?.message || 'Failed to reject suggestion';
				return;
			}
			await loadAll();
		} catch (err) {
			console.error('Failed to reject suggestion:', err);
			error = 'Failed to reject suggestion';
		} finally {
			busy = false;
		}
	}

	function formatCurrency(cents: number): string {
		return (cents / 100).toFixed(2);
	}

	function formatMoney(cents: number, currency: string = 'USD'): string {
		try {
			return new Intl.NumberFormat('en-US', {
				style: 'currency',
				currency
			}).format(cents / 100);
		} catch {
			return `$${(cents / 100).toFixed(2)}`;
		}
	}

	function reviewAccountCurrency(review: Review): string {
		const accountId = review.transaction?.account_id;
		return accounts.find((account) => account.id === accountId)?.currency || 'USD';
	}

	function accountCurrencyForId(accountId: number): string {
		return accounts.find((account) => account.id === accountId)?.currency || 'USD';
	}

	function suggestionTagName(suggestion: Suggestion): string {
		if (suggestion.tag_name) return suggestion.tag_name;
		return tags.find((tag) => tag.id === suggestion.tag_id)?.name || `Tag #${suggestion.tag_id ?? ''}`;
	}

	function currentTagNames(review: Review): string[] {
		return review.transaction?.tags.map((tag) => tag.name) ?? [];
	}

	function tagsWithAdded(review: Review, name?: string): string[] {
		const current = currentTagNames(review);
		if (!name) return current;
		if (current.some((tagName) => tagName.toLowerCase() === name.toLowerCase())) return current;
		return [...current, name];
	}

	function formatTagNames(names: string[]): string {
		return names.length > 0 ? names.join(', ') : 'None';
	}

	function currentCategoryForLine(review: Review, lineId?: number): string {
		const line = review.transaction?.lines.find((entry) => entry.id === lineId);
		return line?.category_id ? categoryLabel(line.category_id) : 'Uncategorized';
	}

	function lineContext(review: Review, lineId?: number): string {
		const lines = review.transaction?.lines ?? [];
		const index = lines.findIndex((entry) => entry.id === lineId);
		if (index === -1) return 'Line';
		const line = lines[index];
		return line.description ? `Line ${index + 1}: ${line.description}` : `Line ${index + 1}`;
	}

	function currentMultiCurrencyText(review: Review): string {
		const transaction = review.transaction;
		if (!transaction?.receipt_currency) return 'None';
		return `${transaction.receipt_currency} ${formatMoney(
			transaction.receipt_total_cents || 0,
			transaction.receipt_currency
		)}`;
	}

	function multiCurrencyLinePreview(
		review: Review,
		suggestion: Suggestion
	): Array<{ id: number; index: number; description: string | null; before: number; after: number }> {
		const transaction = review.transaction;
		const receiptTotalCents = Math.abs(suggestion.receipt_total_cents || 0);
		if (!transaction || receiptTotalCents <= 0 || transaction.total_cents === 0) return [];
		const lines = transaction.lines;
		let allocated = 0;
		return lines.map((line, index) => {
			let after: number;
			if (index === lines.length - 1) {
				after = receiptTotalCents - allocated;
			} else {
				after = Math.round(
					(line.amount_cents * receiptTotalCents) / transaction.total_cents
				);
				allocated += after;
			}
			return {
				id: line.id,
				index,
				description: line.description,
				before: line.amount_cents,
				after
			};
		});
	}

	function formatDate(value: string): string {
		return new Date(value).toLocaleDateString('en-US', {
			year: 'numeric',
			month: 'short',
			day: 'numeric'
		});
	}

	function categoryLabel(id?: number, fallbackName?: string): string {
		if (fallbackName) return fallbackName;
		if (id !== undefined) {
			const category = categories.find((entry) => entry.id === id);
			if (category) return category.name;
		}
		return id ? `Category #${id}` : 'Uncategorized';
	}

	function transactionCategories(review: Review): Category[] {
		const ids = Array.from(
			new Set(
				(review.transaction?.lines ?? [])
					.map((line) => line.category_id)
					.filter((id): id is number => typeof id === 'number')
			)
		);
		return ids.map(
			(id) =>
				categories.find((category) => category.id === id) ?? {
					id,
					name: `Category #${id}`,
					type: null,
					parent_id: null
				}
		);
	}

	function describeSuggestion(review: Review, suggestion: Suggestion): string {
		if (suggestion.type === 'category') {
			return `Category for ${lineContext(review, suggestion.line_id)}: ${categoryLabel(suggestion.category_id, suggestion.category_name)}`;
		}
		if (suggestion.type === 'tag') {
			return `Add tag ${suggestion.tag_name || `#${suggestion.tag_id}`}`;
		}
		if (suggestion.type === 'new_tag') {
			return `Create and add new tag "${suggestion.name}" (review-only)`;
		}
		if (suggestion.type === 'multi_currency') {
			return `Set multi-currency: ${suggestion.receipt_currency} ${formatCurrency(
				suggestion.receipt_total_cents || 0
			)} at rate ${suggestion.exchange_rate_thousandths} (estimated)`;
		}
		if (suggestion.type === 'fee_link') {
			if (!suggestion.applies_to_transaction_id) {
				return 'Fee classification: standalone (no related entry found)';
			}
			if (suggestion.target_transaction) {
				return `Link as fee for ${formatDate(suggestion.target_transaction.date)} · ${
					suggestion.target_transaction.counterparty || 'Unknown counterparty'
				} · ${formatMoney(
					suggestion.target_transaction.total_cents,
					accountCurrencyForId(suggestion.target_transaction.account_id)
				)}`;
			}
			return 'Link as fee for related entry';
		}
		return suggestion.key;
	}

	function statusBadge(status: Suggestion['status']): string {
		if (status === 'applied') return 'bg-green-100 text-green-800';
		if (status === 'rejected') return 'bg-gray-100 text-gray-600';
		return 'bg-amber-100 text-amber-800';
	}

	function pendingSuggestions(review: Review): Suggestion[] {
		return (review.suggestions?.suggestions ?? []).filter(
			(s) =>
				s.status === 'pending' &&
				!(s.type === 'fee_link' && s.applies_to_transaction_id === null)
		);
	}


</script>

<svelte:head>
	<title>AI Review - Accounting App</title>
</svelte:head>

<div class="min-h-screen bg-gray-50">
	<Navigation />

	<main class="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
		<div class="mb-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
			<div>
				<h1 class="text-3xl font-bold text-gray-900">AI Review</h1>
				<p class="mt-1 text-sm text-gray-600">
					Review AI enrichment suggestions for imported transactions.
				</p>
			</div>
			<div class="flex flex-wrap gap-2">
				<Button variant="outline" onclick={loadAll} disabled={busy}>Refresh</Button>
				<Button variant="outline" onclick={approveAll} disabled={busy || reviews.length === 0}>
					Approve All{reviews.length > 0 ? ` (${reviews.length})` : ''}
				</Button>
				<Button onclick={processPending} disabled={busy}>
					{busy ? 'Working...' : 'Process / Retry Pending'}
				</Button>
			</div>
		</div>

		<Card title="Queue Status">
			<div class="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
				<div class="rounded-md bg-amber-50 border border-amber-200 p-3">
					<div class="text-amber-700">Pending</div>
					<div class="text-2xl font-semibold text-amber-900">{status.pending}</div>
				</div>
				<div class="rounded-md bg-blue-50 border border-blue-200 p-3">
					<div class="text-blue-700">Processing</div>
					<div class="text-2xl font-semibold text-blue-900">{status.processing}</div>
				</div>
				<div class="rounded-md bg-green-50 border border-green-200 p-3">
					<div class="text-green-700">Complete</div>
					<div class="text-2xl font-semibold text-green-900">{status.complete}</div>
				</div>
				<div class="rounded-md bg-red-50 border border-red-200 p-3">
					<div class="text-red-700">Failed</div>
					<div class="text-2xl font-semibold text-red-900">{status.failed}</div>
				</div>
			</div>
		</Card>

		<div class="mt-5 space-y-4">
			{#if error}
				<div class="p-4 bg-red-50 border border-red-200 rounded-md">
					<p class="text-sm text-red-600">{error}</p>
				</div>
			{/if}

			{#if loading}
				<div class="text-center py-12">
					<div class="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
					<p class="mt-2 text-sm text-gray-600">Loading reviews...</p>
				</div>
			{:else if reviews.length === 0}
				<Card title="Nothing waiting for review">
					<p class="text-sm text-gray-600">
						Imported transactions appear here until you approve them. Import transactions with
						AI enrichment enabled to get suggestions.
					</p>
				</Card>
			{:else}
				{#each reviews as review}
					<Card>
						<div class="space-y-3">
							<div class="flex flex-wrap items-start justify-between gap-2">
								<div>
									<h2 class="text-base font-semibold text-gray-900">
										{review.transaction?.counterparty || 'Unknown counterparty'}
										{#if review.transaction}
											· ${formatCurrency(review.transaction.total_cents)}
											{#if review.transaction.receipt_currency}
												/ {formatCurrency(review.transaction.receipt_total_cents || 0)}
												{review.transaction.receipt_currency}
											{/if}
										{/if}
									</h2>
									{#if review.transaction}
										<p class="text-xs text-gray-500 mt-1">
											{formatDate(review.transaction.date)} ·
											{accounts.find((account) => account.id === review.transaction?.account_id)
												?.displayName || `Account #${review.transaction.account_id}`}
											{#if review.model} · model {review.model}{/if}
										</p>
									{/if}
								</div>
								<div class="flex flex-wrap items-center gap-2">
									{#if review.transaction}
										<Button
											variant="outline"
											size="small"
											disabled={busy}
											onclick={() => openManualEdit(review)}
										>
											Edit manually
										</Button>
									{/if}
									<Button
										variant="primary"
										size="small"
										disabled={busy}
										onclick={() => approveReview(review)}
									>
										Approve
									</Button>
									{#if review.status !== 'complete'}
										<span class="inline-flex px-2 py-0.5 rounded text-xs font-medium bg-gray-100 text-gray-700">
											{review.status}
										</span>
									{/if}
								</div>
							</div>

							{#if review.error}
								<p class="text-sm text-red-600">{review.error}</p>
							{/if}

							{#if review.transaction}
								<div class="rounded-md border border-gray-200 bg-gray-50 p-3 space-y-3 text-xs text-gray-600">
									<div class="space-y-1">
										{#each review.transaction.lines as line, index}
											<div>
												<span class="font-medium text-gray-700">Line {index + 1}:</span>
												{line.description || '(no description)'} —
												<span class="font-medium text-gray-800">${formatCurrency(line.amount_cents)}</span>
											</div>
										{/each}
									</div>
									<div>
										<div class="text-[11px] font-semibold uppercase tracking-wide text-gray-500 mb-1">
											Category
										</div>
										{#if transactionCategories(review).length > 0}
											<div class="flex flex-wrap gap-1">
												{#each transactionCategories(review) as category}
													<span class="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-blue-100 text-blue-800">
														{category.name}
													</span>
												{/each}
											</div>
										{:else}
											<span class="text-xs text-gray-500">Uncategorized</span>
										{/if}
									</div>
									<div>
										<div class="text-[11px] font-semibold uppercase tracking-wide text-gray-500 mb-1">
											Tags
										</div>
										{#if review.transaction.tags.length > 0}
											<div class="flex flex-wrap gap-1">
												{#each review.transaction.tags as tag}
													<span
														class="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium"
														style="background-color: {tag.color ? tag.color + '20' : '#E0E7FF'}; color: {tag.color || '#4F46E5'}; border: 1px solid {tag.color || '#C7D2FE'}"
													>
														<i class="fas fa-tag mr-1" style="font-size: 0.65rem;"></i>
														{tag.name}
													</span>
												{/each}
											</div>
										{:else}
											<span class="text-xs text-gray-500">No tags</span>
										{/if}
									</div>
								</div>
							{/if}

							{#if review.status === 'failed'}
								<p class="text-sm text-red-600">
									Analysis failed.{review.error ? ` ${review.error}` : ''}
								</p>
							{:else if review.suggestions && review.suggestions.suggestions.length > 0}
								<div class="space-y-2">
									{#each review.suggestions.suggestions as suggestion}
										<div class="border border-gray-200 rounded-md p-3 space-y-3">
											<div class="flex flex-wrap items-start justify-between gap-3">
												<div class="text-sm">
													<p class="font-medium text-gray-900">{describeSuggestion(review, suggestion)}</p>
													<p class="text-xs text-gray-600 mt-1">
														Confidence {(suggestion.confidence * 100).toFixed(0)}% · {suggestion.rationale}
													</p>
													<span class="inline-flex mt-1 px-2 py-0.5 rounded text-xs font-medium {statusBadge(suggestion.status)}">
														{suggestion.status}
													</span>
												</div>
												{#if suggestion.status === 'pending'}
													<div class="flex gap-2">
														<Button
															variant="primary"
															size="small"
															disabled={busy}
															onclick={() => accept(review, [suggestion.key])}
														>
															{suggestion.type === 'fee_link' &&
															suggestion.applies_to_transaction_id === null
																? 'Confirm standalone'
																: 'Accept'}
														</Button>
														<Button
															variant="outline"
															size="small"
															disabled={busy}
															onclick={() => reject(review, [suggestion.key])}
														>
															Reject
														</Button>
													</div>
												{/if}
											</div>

											{#if suggestion.status === 'pending'}
											<div class="rounded-md border border-blue-100 bg-blue-50/60 p-3 text-xs text-gray-700 space-y-1">
												<p class="font-semibold text-gray-800">If accepted</p>
												{#if suggestion.type === 'category'}
													<p>
														{lineContext(review, suggestion.line_id)} — Category:
														<span class="line-through text-gray-500">
															{currentCategoryForLine(review, suggestion.line_id)}
														</span>
														<span class="mx-1 text-gray-400">→</span>
														<span class="font-semibold text-blue-800">
															{categoryLabel(suggestion.category_id, suggestion.category_name)}
														</span>
													</p>
													<p class="text-gray-500">Only that line's category is changed; other fields stay the same.</p>
												{:else if suggestion.type === 'tag'}
													<p>
														Tags: {formatTagNames(currentTagNames(review))}
														<span class="mx-1 text-gray-400">→</span>
														<span class="font-semibold text-blue-800">
															{formatTagNames(tagsWithAdded(review, suggestionTagName(suggestion)))}
														</span>
													</p>
													<p class="text-gray-500">Adds this tag; existing tags are kept.</p>
												{:else if suggestion.type === 'new_tag'}
													<p>
														Tags: {formatTagNames(currentTagNames(review))}
														<span class="mx-1 text-gray-400">→</span>
														<span class="font-semibold text-blue-800">
															{formatTagNames(tagsWithAdded(review, suggestion.name))}
														</span>
													</p>
													<p class="text-gray-500">
														Creates the new tag "{suggestion.name}" and adds it to this transaction.
													</p>
												{:else if suggestion.type === 'multi_currency'}
													<p>
														Multi-currency: {currentMultiCurrencyText(review)}
														<span class="mx-1 text-gray-400">→</span>
														<span class="font-semibold text-blue-800">
															{suggestion.receipt_currency}
															{formatMoney(
																suggestion.receipt_total_cents || 0,
																suggestion.receipt_currency || 'USD'
															)}
															@ {((suggestion.exchange_rate_thousandths || 0) / 1000).toFixed(3)}
															{suggestion.receipt_currency} per {reviewAccountCurrency(review)}
															(estimated)
														</span>
													</p>
													{#if multiCurrencyLinePreview(review, suggestion).length > 0}
														<ul class="list-disc list-inside space-y-0.5 text-gray-600">
															{#each multiCurrencyLinePreview(review, suggestion) as change}
																<li>
																	Line {change.index + 1}{change.description ? ` (${change.description})` : ''}:
																	{formatMoney(change.before, reviewAccountCurrency(review))}
																	→
																	{formatMoney(
																		change.after,
																		suggestion.receipt_currency || reviewAccountCurrency(review)
																	)}
																</li>
															{/each}
														</ul>
													{/if}
													<p class="text-gray-500">
														The charged total stays
														{formatMoney(review.transaction?.total_cents || 0, reviewAccountCurrency(review))};
														line amounts are rewritten to the receipt currency so they sum to the receipt total.
													</p>
												{:else if suggestion.type === 'fee_link'}
													{#if suggestion.applies_to_transaction_id === null}
														<p>
															Fields and links:
															<span class="font-semibold text-blue-800">No change</span>
														</p>
														<p class="text-gray-500">
															Accepting only confirms this is a standalone fee with no related entry.
															No fields or links are modified.
														</p>
													{:else}
														<p>
															Link: None
															<span class="mx-1 text-gray-400">→</span>
															<span class="font-semibold text-blue-800">
																Fee for {suggestion.target_transaction
																	? `${formatDate(suggestion.target_transaction.date)} · ${suggestion.target_transaction.counterparty || 'Unknown counterparty'} · ${formatMoney(
																			suggestion.target_transaction.total_cents,
																			accountCurrencyForId(suggestion.target_transaction.account_id)
																		)}`
																	: 'related entry'}
															</span>
														</p>
														{#if suggestion.target_transaction}
															<p class="text-gray-600">
																{formatDate(suggestion.target_transaction.date)} ·
																{suggestion.target_transaction.counterparty || 'Unknown counterparty'} ·
																{formatMoney(
																	suggestion.target_transaction.total_cents,
																	accountCurrencyForId(suggestion.target_transaction.account_id)
																)}
															</p>
														{/if}
														<p class="text-gray-500">
															Adds a "fee for" link to that entry. Its own fields do not change.
														</p>
													{/if}
												{/if}
											</div>
											{/if}
										</div>
									{/each}
									{#if pendingSuggestions(review).length > 0}
										<div class="flex gap-2 pt-1">
											<Button
												variant="outline"
												size="small"
												disabled={busy}
												onclick={() => accept(review, undefined, true)}
											>
												Accept all pending
											</Button>
											<Button
												variant="outline"
												size="small"
												disabled={busy}
												onclick={() => reject(review, undefined, true)}
											>
												Reject all pending
											</Button>
										</div>
									{/if}
								</div>
							{:else if review.status === 'complete'}
								<p class="text-sm text-gray-600">
									No pending suggestions. Review or edit manually if needed, then approve.
								</p>
							{:else}
								<p class="text-sm text-gray-600">
									Waiting for processing... ({review.status})
								</p>
							{/if}
						</div>
					</Card>
				{/each}
			{/if}
		</div>
	</main>

	<TransactionEditModal
		bind:open={manualEditOpen}
		transactionId={manualEditReview?.transactionId ?? null}
		suggestions={manualEditReview?.suggestions?.suggestions ?? []}
		{accounts}
		{categories}
		{tags}
		{getAuthHeaders}
		onCreateCategory={createCategory}
		onCreateTag={createTag}
		onSaved={handleManualSaved}
	/>
</div>
