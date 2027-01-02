<script lang="ts">
	import Modal from './Modal.svelte';
	import Button from './Button.svelte';
	import TextInput from './TextInput.svelte';
	import Typeahead from './Typeahead.svelte';
	import { confirm } from '$lib/stores/confirmationStore';

	interface Account {
		id: number;
		code?: string;
		name?: string;
		type?: string;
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

	interface Attachment {
		id: number;
		transaction_id: number;
		filename: string;
		file_path: string;
		file_size: number;
		mime_type: string;
		description: string | null;
	}

	export interface EditSuggestion {
		key: string;
		type: 'category' | 'tag' | 'new_tag' | 'multi_currency' | 'fee_link';
		status: 'pending' | 'applied' | 'rejected';
		confidence?: number;
		rationale?: string;
		line_id?: number;
		category_id?: number;
		category_name?: string;
		tag_id?: number;
		tag_name?: string;
		name?: string;
		receipt_currency?: string;
		exchange_rate_thousandths?: number;
		receipt_total_cents?: number;
	}

	interface EditLine {
		line_id?: number;
		category: Category | null;
		description: string;
		amount: number;
	}

	interface Props {
		open?: boolean;
		transactionId?: number | null;
		suggestions?: EditSuggestion[];
		accounts: Account[];
		categories: Category[];
		tags: Tag[];
		getAuthHeaders: () => HeadersInit;
		onCreateCategory: (name: string) => Promise<Category>;
		onCreateTag: (name: string) => Promise<Tag>;
		onSaved?: (action: 'saved' | 'deleted') => void | Promise<void>;
	}

	let {
		open = $bindable(false),
		transactionId = null,
		suggestions = [],
		accounts,
		categories,
		tags,
		getAuthHeaders,
		onCreateCategory,
		onCreateTag,
		onSaved
	}: Props = $props();

	let loading = $state(false);
	let saving = $state(false);
	let loadError = $state('');
	let saveError = $state('');
	let attachments = $state<Attachment[]>([]);
	let uploadingFiles = $state<File[]>([]);

	let form = $state({
		id: 0,
		transaction_date: '',
		account: null as Account | null,
		counterparty: '',
		total: 0,
		receiptCurrency: '',
		receiptTotal: 0,
		reference: '',
		memo: '',
		lines: [] as EditLine[],
		tags: [] as Tag[]
	});

	let wasOpen = false;
	$effect(() => {
		if (open && transactionId && !wasOpen) {
			wasOpen = true;
			void loadTransaction(transactionId);
		} else if (!open) {
			wasOpen = false;
		}
	});

	function dateToUTCString(date: Date | string): string {
		const d = typeof date === 'string' ? new Date(date) : date;
		const year = d.getUTCFullYear();
		const month = String(d.getUTCMonth() + 1).padStart(2, '0');
		const day = String(d.getUTCDate()).padStart(2, '0');
		return `${year}-${month}-${day}`;
	}

	function getAccountCurrency(account: Account | null): string {
		return account?.currency || 'USD';
	}

	function resolveCategory(id?: number, name?: string): Category | null {
		if (id === undefined || id === null) return null;
		return (
			categories.find((category) => category.id === id) ?? {
				id,
				name: name || `Category #${id}`,
				type: null,
				parent_id: null
			}
		);
	}

	function resolveTag(id?: number, name?: string): Tag | null {
		if (id === undefined || id === null) return null;
		return (
			tags.find((tag) => tag.id === id) ?? {
				id,
				name: name || `Tag #${id}`,
				color: null
			}
		);
	}

	function applySuggestions(
		target: typeof form,
		pendingSuggestions: EditSuggestion[],
		transactionTotalCents: number
	): void {
		let pseudoTagId = -1;
		for (const suggestion of pendingSuggestions) {
			if (suggestion.type === 'category') {
				const line = target.lines.find((entry) => entry.line_id === suggestion.line_id);
				if (line) {
					line.category = resolveCategory(suggestion.category_id, suggestion.category_name);
				}
			} else if (suggestion.type === 'tag') {
				const tag = resolveTag(suggestion.tag_id, suggestion.tag_name);
				if (
					tag &&
					!target.tags.some(
						(existing) =>
							existing.id === tag.id ||
							existing.name.toLowerCase() === tag.name.toLowerCase()
					)
				) {
					target.tags = [...target.tags, tag];
				}
			} else if (suggestion.type === 'new_tag' && suggestion.name) {
				const existing =
					tags.find(
						(tag) => tag.name.toLowerCase() === suggestion.name!.trim().toLowerCase()
					) ||
					target.tags.find(
						(tag) => tag.name.toLowerCase() === suggestion.name!.trim().toLowerCase()
					);
				if (existing) {
					if (!target.tags.some((tag) => tag.id === existing.id)) {
						target.tags = [...target.tags, existing];
					}
				} else if (suggestion.name.trim()) {
					target.tags = [
						...target.tags,
						{ id: pseudoTagId--, name: suggestion.name.trim(), color: null }
					];
				}
			} else if (
				suggestion.type === 'multi_currency' &&
				suggestion.receipt_currency &&
				suggestion.receipt_total_cents
			) {
				const receiptTotalCents = Math.abs(suggestion.receipt_total_cents);
				target.receiptCurrency = suggestion.receipt_currency.toUpperCase();
				target.receiptTotal = receiptTotalCents / 100;
				if (transactionTotalCents !== 0 && target.lines.length > 0) {
					const baseAmounts = target.lines.map((line) => Math.round(line.amount * 100));
					let allocated = 0;
					target.lines = target.lines.map((line, index) => {
						let amountCents: number;
						if (index === target.lines.length - 1) {
							amountCents = receiptTotalCents - allocated;
						} else {
							amountCents = Math.round(
								(baseAmounts[index] * receiptTotalCents) / transactionTotalCents
							);
							allocated += amountCents;
						}
						return { ...line, amount: amountCents / 100 };
					});
				}
			}
		}
	}

	async function loadTransaction(id: number) {
		loading = true;
		loadError = '';
		saveError = '';
		attachments = [];
		uploadingFiles = [];
		try {
			const [transactionResponse, attachmentsResponse] = await Promise.all([
				fetch(`/api/transactions/${id}`, { headers: getAuthHeaders() }),
				fetch(`/api/transactions/${id}/attachments`, { headers: getAuthHeaders() })
			]);
			const transactionBody = await transactionResponse.json();
			if (!transactionResponse.ok) {
				throw new Error(transactionBody.error?.message || 'Failed to load transaction');
			}
			const transaction = transactionBody.data;
			if (attachmentsResponse.ok) {
				const attachmentsBody = await attachmentsResponse.json();
				attachments = attachmentsBody.data || [];
			}

			const loadedTags: Tag[] = (transaction.tags || [])
				.map((tag: Tag) => resolveTag(tag.id, tag.name) || tag)
				.filter(Boolean) as Tag[];
			const loadedForm: typeof form = {
				id: transaction.id,
				transaction_date: dateToUTCString(transaction.transaction_date),
				account: accounts.find((account) => account.id === transaction.account_id) || null,
				counterparty: transaction.counterparty || '',
				total: transaction.total_cents / 100,
				receiptCurrency: transaction.receipt_currency || '',
				receiptTotal: transaction.receipt_total_cents
					? transaction.receipt_total_cents / 100
					: 0,
				reference: transaction.reference || '',
				memo: transaction.memo || '',
				lines: transaction.lines.map((line: any) => ({
					line_id: line.id,
					category: resolveCategory(line.category_id),
					description: line.description || '',
					amount: line.amount_cents / 100
				})),
				tags: loadedTags
			};
			const pending = (suggestions ?? []).filter(
				(suggestion) => suggestion.status === 'pending'
			);
			applySuggestions(loadedForm, pending, transaction.total_cents);
			form = loadedForm;
		} catch (error) {
			loadError = error instanceof Error ? error.message : 'Failed to load transaction';
		} finally {
			loading = false;
		}
	}

	function addLine() {
		form.lines = [
			...form.lines,
			{ category: null, description: '', amount: 0 }
		];
	}

	function removeLine(index: number) {
		if (form.lines.length > 1) {
			form.lines = form.lines.filter((_, currentIndex) => currentIndex !== index);
		}
	}

	async function createTag(name: string): Promise<Tag> {
		return await onCreateTag(name);
	}

	function handleFileSelect(event: Event) {
		const input = event.target as HTMLInputElement;
		if (input.files) {
			uploadingFiles = [...uploadingFiles, ...Array.from(input.files)];
			input.value = '';
		}
	}

	function removeUploadingFile(index: number) {
		uploadingFiles = uploadingFiles.filter((_, currentIndex) => currentIndex !== index);
	}

	async function viewAttachment(attachment: Attachment) {
		try {
			const response = await fetch(`/api/attachments/${attachment.id}`, {
				headers: getAuthHeaders()
			});
			if (!response.ok) {
				const error = await response.json().catch(() => null);
				saveError = error?.error?.message || 'Failed to load attachment';
				return;
			}
			const blob = await response.blob();
			const url = URL.createObjectURL(blob);
			window.open(url, '_blank');
			setTimeout(() => URL.revokeObjectURL(url), 60_000);
		} catch (error) {
			console.error('Failed to view attachment:', error);
			saveError = 'Failed to load attachment';
		}
	}

	async function deleteAttachment(attachment: Attachment) {
		const confirmed = await confirm('Are you sure you want to delete this attachment?', {
			title: 'Delete Attachment',
			confirmText: 'Delete',
			cancelText: 'Cancel',
			variant: 'danger'
		});
		if (!confirmed) return;
		try {
			const response = await fetch(`/api/attachments/${attachment.id}`, {
				method: 'DELETE',
				headers: getAuthHeaders()
			});
			if (!response.ok) {
				const error = await response.json().catch(() => null);
				saveError = error?.error?.message || 'Failed to delete attachment';
				return;
			}
			attachments = attachments.filter((entry) => entry.id !== attachment.id);
		} catch (error) {
			console.error('Failed to delete attachment:', error);
			saveError = 'Failed to delete attachment';
		}
	}

	function formatFileSize(bytes: number): string {
		if (bytes === 0) return '0 Bytes';
		const k = 1024;
		const sizes = ['Bytes', 'KB', 'MB', 'GB'];
		const index = Math.floor(Math.log(bytes) / Math.log(k));
		return `${Math.round((bytes / Math.pow(k, index)) * 100) / 100} ${sizes[index]}`;
	}

	async function handleSave() {
		if (saving) return;
		saveError = '';
		if (!form.account?.id) {
			saveError = 'Please select an account';
			return;
		}
		const totalCents = Math.round(form.total * 100);
		const hasMultiCurrency =
			form.receiptCurrency.trim().length > 0 && form.receiptTotal > 0;
		const receiptTotalCents = hasMultiCurrency ? Math.round(form.receiptTotal * 100) : null;
		const exchangeRate =
			hasMultiCurrency && receiptTotalCents !== null && totalCents !== 0
				? Math.round((receiptTotalCents / Math.abs(totalCents)) * 1000)
				: null;
		if (hasMultiCurrency && (!exchangeRate || exchangeRate <= 0)) {
			saveError = 'Receipt total and charged total must produce a valid exchange rate';
			return;
		}

		saving = true;
		try {
			// Resolve tags created from "new tag" suggestions before saving tags.
			const resolvedTags: Tag[] = [];
			for (const tag of form.tags) {
				let resolved: Tag | null = null;
				if (tag.id > 0) {
					resolved = tags.find((entry) => entry.id === tag.id) ?? tag;
				} else {
					resolved =
						tags.find(
							(entry) => entry.name.toLowerCase() === tag.name.toLowerCase()
						) ?? null;
					if (!resolved) resolved = await createTag(tag.name);
				}
				if (resolved && !resolvedTags.some((entry) => entry.id === resolved!.id)) {
					resolvedTags.push(resolved);
				}
			}

			const payload = {
				transaction_date: `${form.transaction_date}T00:00:00.000Z`,
				account_id: form.account.id,
				counterparty: form.counterparty.trim() || null,
				total_cents: totalCents,
				receipt_currency: hasMultiCurrency
					? form.receiptCurrency.trim().toUpperCase()
					: null,
				receipt_total_cents: hasMultiCurrency ? receiptTotalCents : null,
				exchange_rate_thousandths: hasMultiCurrency ? exchangeRate : null,
				reference: form.reference.trim() || null,
				memo: form.memo.trim() || null,
				lines: form.lines.map((line) => ({
					amount_cents: Math.round(line.amount * 100),
					category_id: line.category?.id ?? null,
					description: line.description.trim() || null
				}))
			};

			const response = await fetch(`/api/transactions/${form.id}`, {
				method: 'PATCH',
				headers: getAuthHeaders(),
				body: JSON.stringify(payload)
			});
			const body = await response.json().catch(() => null);
			if (!response.ok) {
				const details = body?.error?.details;
				const detailText = Array.isArray(details)
					? details
							.map(
								(issue: any) =>
									`${issue.path?.join('.') || 'value'}: ${issue.message}`
							)
							.join('; ')
					: typeof details === 'string'
						? details
						: '';
				saveError =
					body?.error?.message ||
					'Failed to update transaction';
				if (detailText) saveError = `${saveError} (${detailText})`;
				return;
			}

			const tagsResponse = await fetch(`/api/transactions/${form.id}/tags`, {
				method: 'PUT',
				headers: getAuthHeaders(),
				body: JSON.stringify({ tag_ids: resolvedTags.map((tag) => tag.id) })
			});
			if (!tagsResponse.ok) {
				const tagsBody = await tagsResponse.json().catch(() => null);
				saveError = tagsBody?.error?.message || 'Failed to update transaction tags';
				return;
			}

			for (const file of uploadingFiles) {
				const formData = new FormData();
				formData.append('file', file);
				formData.append('transaction_id', String(form.id));
				const token = localStorage.getItem('auth_token');
				const uploadResponse = await fetch('/api/attachments', {
					method: 'POST',
					headers: token ? { Authorization: `Bearer ${token}` } : {},
					body: formData
				});
				if (!uploadResponse.ok) {
					const uploadBody = await uploadResponse.json().catch(() => null);
					saveError = `Transaction saved, but failed to upload ${file.name}: ${
						uploadBody?.error?.message || 'Unknown error'
					}`;
					return;
				}
			}

			open = false;
			await onSaved?.('saved');
		} catch (error) {
			console.error('Failed to update transaction:', error);
			saveError = error instanceof Error ? error.message : 'Failed to update transaction';
		} finally {
			saving = false;
		}
	}

	async function handleDelete() {
		if (!form.id) return;
		const confirmed = await confirm(
			'Are you sure you want to delete this transaction? This action cannot be undone.',
			{
				title: 'Delete Transaction',
				confirmText: 'Delete',
				cancelText: 'Cancel',
				variant: 'danger'
			}
		);
		if (!confirmed) return;
		try {
			const response = await fetch(`/api/transactions/${form.id}`, {
				method: 'DELETE',
				headers: getAuthHeaders()
			});
			if (!response.ok) {
				const body = await response.json().catch(() => null);
				saveError = body?.error?.message || 'Failed to delete transaction';
				return;
			}
			open = false;
			await onSaved?.('deleted');
		} catch (error) {
			console.error('Failed to delete transaction:', error);
			saveError = 'Failed to delete transaction';
		}
	}
</script>

<Modal bind:open title="Edit Transaction">
	{#if loadError}
		<div class="p-3 bg-red-50 border border-red-200 rounded-md mb-4">
			<p class="text-sm text-red-600">{loadError}</p>
		</div>
	{/if}
	{#if saveError}
		<div class="p-3 bg-red-50 border border-red-200 rounded-md mb-4">
			<p class="text-sm text-red-600">{saveError}</p>
		</div>
	{/if}

	{#if loading}
		<div class="text-center py-10">
			<div class="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
			<p class="mt-2 text-sm text-gray-600">Loading transaction...</p>
		</div>
	{:else if form.id}
		<div class="space-y-4">
			<div class="grid grid-cols-1 md:grid-cols-2 gap-4">
				<TextInput
					label="Date"
					type="date"
					bind:value={form.transaction_date}
					required
				/>
				<TextInput
					label="Reference"
					type="text"
					placeholder="e.g., INV-001"
					bind:value={form.reference}
				/>
			</div>

			<Typeahead
				label="Account"
				placeholder="Search accounts..."
				bind:value={form.account}
				options={accounts}
				displayField="displayName"
				valueField="id"
				required={true}
			/>

			<div class="border border-blue-200 bg-blue-50 rounded-lg p-4">
				<div class="text-sm font-medium text-blue-900 mb-3">Transaction Total</div>
				<div class="grid grid-cols-3 gap-4">
					<TextInput
						label="Receipt Currency"
						type="text"
						placeholder={getAccountCurrency(form.account)}
						bind:value={form.receiptCurrency}
					/>
					<TextInput
						label="Receipt Total"
						type="number"
						step="any"
						placeholder="0.00 (negative for refunds)"
						bind:value={form.receiptTotal}
					/>
					<TextInput
						label="Charged ({getAccountCurrency(form.account)})"
						type="number"
						step="any"
						placeholder="0.00 (negative for refunds)"
						bind:value={form.total}
						required
					/>
				</div>
				{#if form.receiptCurrency && form.receiptCurrency.trim()}
					{@const lineSum = form.lines.reduce((sum, line) => sum + (line.amount || 0), 0)}
					{@const accountCurrency = getAccountCurrency(form.account)}
					{@const isDifferentCurrency =
						form.receiptCurrency.trim().toUpperCase() !== accountCurrency.toUpperCase()}
					{#if isDifferentCurrency}
						{#if form.receiptTotal > 0 && form.total !== 0}
							<div class="mt-3 text-sm text-blue-800">
								<span class="font-medium">Exchange Rate:</span>
								{(form.receiptTotal / Math.abs(form.total)).toFixed(6)}
								{form.receiptCurrency} per {accountCurrency}
							</div>
						{/if}
						{#if lineSum !== form.receiptTotal}
							<div class="mt-2 text-sm text-amber-700">
								<span class="font-medium">
									Line items sum to {lineSum.toFixed(2)} {form.receiptCurrency}
								</span>
								(should equal receipt total)
							</div>
						{/if}
					{:else if form.total > 0 && lineSum !== form.total}
						<div class="mt-3 text-sm text-amber-700">
							<span class="font-medium">Line items sum to {lineSum.toFixed(2)}</span>
							(should equal {form.total.toFixed(2)})
						</div>
					{/if}
				{/if}
			</div>

			<TextInput
				label="Counterparty"
				type="text"
				placeholder="e.g., Coffee Shop"
				bind:value={form.counterparty}
			/>

			<TextInput
				label="Memo"
				type="text"
				placeholder="Description of the transaction"
				bind:value={form.memo}
			/>

			<Typeahead
				label="Tags"
				placeholder="Search or create tags..."
				bind:value={form.tags}
				options={tags}
				displayField="name"
				valueField="id"
				creatable={true}
				onCreate={createTag}
				multiple={true}
			/>

			<div class="border-t border-gray-200 pt-4">
				<div class="flex items-center justify-between mb-4">
					<h4 class="text-sm font-medium text-gray-900">Transaction Lines</h4>
					<Button size="small" variant="outline" onclick={addLine}>
						<svg class="w-4 h-4 mr-1" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
							<path stroke-linecap="round" stroke-linejoin="round" d="M12 4v16m8-8H4" />
						</svg>
						Add Line
					</Button>
				</div>

				<div class="space-y-4">
					{#each form.lines as line, index}
						<div class="p-4 bg-gray-50 rounded-lg space-y-3">
							<div class="flex items-start justify-between">
								<span class="text-sm font-medium text-gray-700">Line {index + 1}</span>
								{#if form.lines.length > 1}
									<button
										onclick={() => removeLine(index)}
										class="text-red-600 hover:text-red-800 text-sm"
									>
										Remove
									</button>
								{/if}
							</div>

							<div class="space-y-3">
								<Typeahead
									label="Category"
									placeholder="Search or create category..."
									bind:value={line.category}
									options={categories}
									displayField="name"
									valueField="id"
									creatable={true}
									onCreate={onCreateCategory}
								/>

								<TextInput
									label="Description"
									type="text"
									placeholder="Line description"
									bind:value={line.description}
								/>

								<TextInput
									label="Amount ({form.receiptCurrency || getAccountCurrency(form.account)})"
									type="number"
									step="any"
									placeholder="0.00 (negative for discounts)"
									bind:value={line.amount}
									required
								/>
							</div>
						</div>
					{/each}
				</div>
			</div>

			<div class="border-t border-gray-200 pt-4">
				<h4 class="text-sm font-medium text-gray-900 mb-3">Attachments</h4>
				{#if attachments.length > 0}
					<div class="space-y-2 mb-4">
						<p class="text-xs text-gray-600 mb-2">Existing attachments:</p>
						{#each attachments as attachment}
							<div class="flex items-center justify-between p-2 bg-gray-50 rounded text-sm">
								<button
									onclick={() => viewAttachment(attachment)}
									class="flex items-center gap-2 text-blue-600 hover:text-blue-800"
								>
									<i class="fas fa-file text-gray-400"></i>
									<span>{attachment.filename}</span>
									<span class="text-gray-500 text-xs">({formatFileSize(attachment.file_size)})</span>
								</button>
								<button
									onclick={() => deleteAttachment(attachment)}
									class="text-red-600 hover:text-red-800"
									title="Delete attachment"
								>
									<i class="fas fa-trash"></i>
								</button>
							</div>
						{/each}
					</div>
				{/if}
				<div class="space-y-2">
					<p class="text-xs text-gray-600 mb-2">Add new attachments:</p>
					<input
						type="file"
						multiple
						accept="image/*,.pdf"
						onchange={handleFileSelect}
						class="block w-full text-sm text-gray-500 file:mr-4 file:py-2 file:px-4 file:rounded file:border-0 file:text-sm file:font-semibold file:bg-blue-50 file:text-blue-700 hover:file:bg-blue-100 cursor-pointer"
					/>
					{#if uploadingFiles.length > 0}
						<div class="mt-2 space-y-1">
							{#each uploadingFiles as file, index}
								<div class="flex items-center justify-between p-2 bg-gray-50 rounded text-sm">
									<div class="flex items-center gap-2">
										<i class="fas fa-file text-gray-400"></i>
										<span class="text-gray-700">{file.name}</span>
										<span class="text-gray-500">({formatFileSize(file.size)})</span>
									</div>
									<button
										onclick={() => removeUploadingFile(index)}
										class="text-red-600 hover:text-red-800"
										aria-label="Remove file"
									>
										<i class="fas fa-times"></i>
									</button>
								</div>
							{/each}
						</div>
					{/if}
				</div>
			</div>
		</div>
	{/if}

	{#snippet footer()}
		{#if form.id}
			<div class="flex justify-between items-center w-full">
				<Button
					variant="outline"
					onclick={handleDelete}
					disabled={saving}
					class="text-red-600 hover:text-red-700 hover:bg-red-50 border-red-300"
				>
					<i class="fas fa-trash mr-2"></i>
					Delete
				</Button>
				<div class="flex gap-3">
					<Button variant="outline" onclick={() => (open = false)} disabled={saving}>
						Cancel
					</Button>
					<Button onclick={handleSave} disabled={saving || loading}>
						{saving ? 'Saving...' : 'Update Transaction'}
					</Button>
				</div>
			</div>
		{:else}
			<Button variant="outline" onclick={() => (open = false)} disabled={saving}>
				Close
			</Button>
		{/if}
	{/snippet}
</Modal>
