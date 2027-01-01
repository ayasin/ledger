<script lang="ts">
	import Navigation from '$lib/components/Navigation.svelte';
	import Card from '$lib/components/Card.svelte';
	import Button from '$lib/components/Button.svelte';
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
	}

	interface Review {
		id: number;
		transactionId: number;
		status: 'pending' | 'processing' | 'complete' | 'failed';
		model: string | null;
		error: string | null;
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

	let reviews = $state<Review[]>([]);
	let status = $state<QueueStatus>({ pending: 0, processing: 0, complete: 0, failed: 0 });
	let loading = $state(true);
	let busy = $state(false);
	let error = $state('');
	let pollTimer: ReturnType<typeof setInterval> | null = null;

	function getAuthHeaders(): HeadersInit {
		const token = localStorage.getItem('auth_token');
		return {
			'Content-Type': 'application/json',
			...(token ? { Authorization: `Bearer ${token}` } : {})
		};
	}

	onMount(async () => {
		await loadAll();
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

	function formatDate(value: string): string {
		return new Date(value).toLocaleDateString('en-US', {
			year: 'numeric',
			month: 'short',
			day: 'numeric'
		});
	}

	function describeSuggestion(suggestion: Suggestion): string {
		if (suggestion.type === 'category') {
			return `Line #${suggestion.line_id}: category ${suggestion.category_name || `#${suggestion.category_id}`}`;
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
			return suggestion.applies_to_transaction_id
				? `Fee applies to transaction #${suggestion.applies_to_transaction_id}`
				: 'Standalone fee (no related transaction found)';
		}
		return suggestion.key;
	}

	function statusBadge(status: Suggestion['status']): string {
		if (status === 'applied') return 'bg-green-100 text-green-800';
		if (status === 'rejected') return 'bg-gray-100 text-gray-600';
		return 'bg-amber-100 text-amber-800';
	}

	function pendingSuggestions(review: Review): Suggestion[] {
		return (review.suggestions?.suggestions ?? []).filter((s) => s.status === 'pending');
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
				<Card title="No AI analyses yet">
					<p class="text-sm text-gray-600">
						Import transactions with AI enrichment enabled to create review items.
					</p>
				</Card>
			{:else}
				{#each reviews as review}
					<Card>
						<div class="space-y-3">
							<div class="flex flex-wrap items-start justify-between gap-2">
								<div>
									<h2 class="text-base font-semibold text-gray-900">
										Transaction #{review.transactionId}
										{#if review.transaction}
											· {review.transaction.counterparty || 'Unknown counterparty'} ·
											${formatCurrency(review.transaction.total_cents)}
											{#if review.transaction.receipt_currency}
												/ {formatCurrency(review.transaction.receipt_total_cents || 0)}
												{review.transaction.receipt_currency}
											{/if}
										{/if}
									</h2>
									{#if review.transaction}
										<p class="text-xs text-gray-500 mt-1">
											{formatDate(review.transaction.date)} · Account #{review.transaction.account_id}
											{#if review.model} · model {review.model}{/if}
										</p>
									{/if}
								</div>
								<span class="inline-flex px-2 py-0.5 rounded text-xs font-medium bg-gray-100 text-gray-700">
									{review.status}
								</span>
							</div>

							{#if review.error}
								<p class="text-sm text-red-600">{review.error}</p>
							{/if}

							{#if review.transaction}
								<div class="text-xs text-gray-600 space-y-1">
									{#each review.transaction.lines as line}
										<div>
											Line #{line.id}: {line.description || '(no description)'} —
											${formatCurrency(line.amount_cents)}
											· category {line.category_id ? `#${line.category_id}` : 'none'}
										</div>
									{/each}
									{#if review.transaction.tags.length > 0}
										<div>Tags: {review.transaction.tags.map((tag) => tag.name).join(', ')}</div>
									{/if}
								</div>
							{/if}

							{#if review.status === 'failed'}
								<p class="text-sm text-red-600">
									Analysis failed.{review.error ? ` ${review.error}` : ''}
								</p>
							{:else if review.suggestions && review.suggestions.suggestions.length > 0}
								<div class="space-y-2">
									{#each review.suggestions.suggestions as suggestion}
										<div class="border border-gray-200 rounded-md p-3 flex flex-wrap items-start justify-between gap-3">
											<div class="text-sm">
												<p class="font-medium text-gray-900">{describeSuggestion(suggestion)}</p>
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
														Accept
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
								<p class="text-sm text-gray-600">No suggestions for this transaction.</p>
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
</div>
