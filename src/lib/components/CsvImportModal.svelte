<script lang="ts">
	import Modal from './Modal.svelte';
	import Button from './Button.svelte';

	interface Props {
		open?: boolean;
		accountId?: number;
		accountName?: string;
		accountCurrency?: string;
		onclose?: () => void;
		onimport?: (data: ImportData) => void | Promise<void>;
		onpdfimport?: (data: ImportPdfData) => void | Promise<void>;
	}

	interface Category {
		id: number;
		name: string;
	}

	interface Tag {
		id: number;
		name: string;
	}

	export interface ImportData {
		accountId: number;
		columnMapping: Record<string, string>;
		rows: string[][];
		hasHeader: boolean;
		enrichWithAi: boolean;
	}

	interface StatementTransaction {
		transaction_date: string;
		counterparty: string | null;
		amount_cents: number;
		receipt_currency: string | null;
		receipt_total_cents: number | null;
		exchange_rate_thousandths: number | null;
		reference: string | null;
		memo: string | null;
		description: string | null;
		category_name: string | null;
		confidence: number;
	}

	interface ExistingTransactionMatch {
		transaction: {
			id: number;
			transaction_date: string;
			account_id: number;
			account_name: string;
			account_code: string;
			account_currency: string;
			counterparty: string | null;
			total_cents: number;
			receipt_currency: string | null;
			receipt_total_cents: number | null;
			reference: string | null;
			status: string;
		};
		score: number;
		confidence: 'high' | 'medium' | 'low';
		reasons: string[];
		mismatches: string[];
	}

	export interface ImportPdfData {
		accountId: number;
		transactions: StatementTransaction[];
		enrichWithAi: boolean;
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
			payment_last4?: string | null;
		};
		score: number;
		confidence: 'high' | 'medium' | 'low';
		reasons: string[];
		mismatches: string[];
	}

	interface CheckedRow {
		row_index: number;
		row_number: number;
		parsed: {
			transaction_date: string;
			counterparty: string | null;
			amount_cents: number;
			currency: string;
			receipt_currency: string | null;
			receipt_total_cents: number | null;
		} | null;
		error: string | null;
		likely_matches: LikelyReceiptMatch[];
	}

	interface MatchCheckResult {
		rows: CheckedRow[];
		summary: {
			total_rows: number;
			valid_rows: number;
			invalid_rows: number;
			rows_with_likely_matches: number;
			rows_without_likely_matches: number;
		};
	}

	interface PdfPreviewRow {
		index: number;
		row_number: number;
		transaction: StatementTransaction;
		existing_matches: ExistingTransactionMatch[];
		likely_receipt_matches: LikelyReceiptMatch[];
		suggested_skip: boolean;
		selected: boolean;
	}

	interface PdfPreviewSummary {
		total_transactions: number;
		rows_with_existing_matches: number;
		rows_with_high_confidence_existing_matches: number;
		rows_with_receipt_matches: number;
	}

	let {
		open = $bindable(false),
		accountId,
		accountName,
		accountCurrency,
		onclose,
		onimport,
		onpdfimport
	}: Props = $props();

	let file: File | null = $state(null);
	let csvData: string[][] = $state([]);
	let headers: string[] = $state([]);
	let hasHeader = $state(true);
	let previewRows: string[][] = $state([]);
	let step = $state<'upload' | 'mapping' | 'pdf-preview'>('upload');
	let importing = $state(false);
	let enrichWithAi = $state(true);
	let checkingMatches = $state(false);
	let matchPreview = $state<MatchCheckResult | null>(null);
	let matchError = $state('');
	let pdfFileName = $state('');
	let extractingPdf = $state(false);
	let pdfError = $state('');
	let pdfRows = $state<PdfPreviewRow[]>([]);
	let pdfSummary = $state<PdfPreviewSummary | null>(null);
	let pdfModel = $state<string | null>(null);
	let pdfProgressStatus = $state('');
	let pdfLiveOutput = $state('');
	let pdfStreamedChunks = $state(0);
	let streamOutputEl = $state<HTMLElement | null>(null);
	let lastPdfStreamKind = '';

	// Column mapping: CSV column index -> field name
	let columnMapping = $state<Record<string, string>>({});

	$effect(() => {
		if (streamOutputEl && pdfLiveOutput) {
			streamOutputEl.scrollTop = streamOutputEl.scrollHeight;
		}
	});

	const availableFields = [
		{ value: '', label: '-- Skip Column --' },
		{ value: 'date', label: 'Transaction Date (Required)' },
		{ value: 'counterparty', label: 'Counterparty' },
		{ value: 'amount', label: 'Amount (Required)' },
		{ value: 'receipt_currency', label: 'Receipt Currency' },
		{ value: 'receipt_amount', label: 'Receipt Amount' },
		{ value: 'exchange_rate', label: 'Exchange Rate' },
		{ value: 'reference', label: 'Reference' },
		{ value: 'memo', label: 'Memo' },
		{ value: 'category', label: 'Category Name' },
		{ value: 'description', label: 'Line Description' },
		{ value: 'tags', label: 'Tags (comma-separated)' }
	];

	function handleFileSelect(event: Event) {
		const target = event.target as HTMLInputElement;
		if (target.files && target.files.length > 0) {
			file = target.files[0];
			if (file.name.toLowerCase().endsWith('.pdf') || file.type === 'application/pdf') {
				handlePdfFile(file);
			} else {
				parseCSV(file);
			}
		}
		target.value = '';
	}

	async function parseCSV(file: File) {
		const text = await file.text();
		const lines = text.split('\n').filter(line => line.trim());

		const parsed = lines.map(line => {
			// Simple CSV parsing (handles quoted values)
			const values: string[] = [];
			let current = '';
			let inQuotes = false;

			for (let i = 0; i < line.length; i++) {
				const char = line[i];

				if (char === '"') {
					if (inQuotes && line[i + 1] === '"') {
						current += '"';
						i++;
					} else {
						inQuotes = !inQuotes;
					}
				} else if (char === ',' && !inQuotes) {
					values.push(current.trim());
					current = '';
				} else {
					current += char;
				}
			}
			values.push(current.trim());

			return values;
		});

		csvData = parsed;

		if (parsed.length > 0) {
			if (hasHeader) {
				headers = parsed[0];
				previewRows = parsed.slice(1, 6); // Show first 5 data rows
			} else {
				headers = parsed[0].map((_, i) => `Column ${i + 1}`);
				previewRows = parsed.slice(0, 5);
			}

			// Auto-detect common column names
			autoMapColumns();
			step = 'mapping';
		}
	}

	function autoMapColumns() {
		headers.forEach((header, index) => {
			const lower = header.toLowerCase();

			if (lower.includes('date')) {
				columnMapping[index.toString()] = 'date';
			} else if (lower.includes('amount') || lower.includes('total')) {
				if (!Object.values(columnMapping).includes('amount')) {
					columnMapping[index.toString()] = 'amount';
				}
			} else if (lower.includes('description') || lower.includes('memo')) {
				if (!Object.values(columnMapping).includes('description')) {
					columnMapping[index.toString()] = 'description';
				} else {
					columnMapping[index.toString()] = 'memo';
				}
			} else if (lower.includes('counterparty') || lower.includes('vendor') || lower.includes('merchant')) {
				columnMapping[index.toString()] = 'counterparty';
			} else if (lower.includes('category')) {
				columnMapping[index.toString()] = 'category';
			} else if (lower.includes('reference') || lower.includes('ref')) {
				columnMapping[index.toString()] = 'reference';
			} else if (lower.includes('tag')) {
				columnMapping[index.toString()] = 'tags';
			}
		});
	}

	function validateMapping(): boolean {
		const mappedFields = Object.values(columnMapping);
		if (!mappedFields.includes('date')) {
			alert('Please map the Date column');
			return false;
		}
		if (!mappedFields.includes('amount')) {
			alert('Please map the Amount column');
			return false;
		}
		return true;
	}

	function getDataRows(): string[][] {
		return hasHeader ? csvData.slice(1) : csvData;
	}

	async function handleImport() {
		if (!accountId || importing) return;
		if (!validateMapping()) return;

		importing = true;
		try {
			await onimport?.({
				accountId,
				columnMapping,
				rows: getDataRows(),
				hasHeader,
				enrichWithAi
			});
		} finally {
			importing = false;
		}
	}

	async function checkMatches() {
		if (!accountId) return;
		if (!validateMapping()) return;
		checkingMatches = true;
		matchError = '';
		try {
			const token = localStorage.getItem('auth_token');
			const response = await fetch('/api/transactions/import/check', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					...(token ? { Authorization: `Bearer ${token}` } : {})
				},
				body: JSON.stringify({
					accountId,
					columnMapping,
					rows: getDataRows(),
					hasHeader
				})
			});
			const body = await response.json();
			if (!response.ok) {
				matchError = body.error?.message || 'Failed to check for receipt matches';
				matchPreview = null;
				return;
			}
			matchPreview = body.data;
		} catch (error) {
			console.error('Failed to check for receipt matches:', error);
			matchError = 'Failed to check for receipt matches';
			matchPreview = null;
		} finally {
			checkingMatches = false;
		}
	}

	async function handlePdfFile(file: File) {
		if (!accountId) return;
		pdfFileName = file.name;
		extractingPdf = true;
		pdfError = '';
		pdfRows = [];
		pdfSummary = null;
		pdfModel = null;
		pdfProgressStatus = 'Uploading statement PDF...';
		pdfLiveOutput = '';
		pdfStreamedChunks = 0;
		lastPdfStreamKind = '';
		step = 'pdf-preview';
		try {
			const formData = new FormData();
			formData.append('accountId', String(accountId));
			formData.append('file', file);
			const token = localStorage.getItem('auth_token');
			const response = await fetch('/api/transactions/import/pdf/extract/stream', {
				method: 'POST',
				headers: token ? { Authorization: `Bearer ${token}` } : {},
				body: formData
			});
			if (!response.ok) {
				const body = await response.json().catch(() => null);
				pdfError = body?.error?.message || 'Failed to extract transactions from statement PDF';
				return;
			}

			const applyResult = (data: any) => {
				pdfModel = data.model || null;
				pdfSummary = data.summary;
				pdfRows = (data.rows || []).map((row: any) => ({
					...row,
					selected: !row.suggested_skip
				}));
				pdfLiveOutput = '';
			};

			const contentType = response.headers.get('content-type') || '';
			if (!contentType.includes('text/event-stream')) {
				const body = await response.json();
				if (body.error) {
					pdfError = body.error.message || 'Failed to extract transactions from statement PDF';
					return;
				}
				applyResult(body.data);
				return;
			}

			const reader = response.body?.getReader();
			if (!reader) {
				throw new Error('Statement extraction stream unavailable');
			}
			const decoder = new TextDecoder();
			let buffer = '';
			let streamError: string | null = null;
			let receivedResult = false;

			const handleEventBlock = (block: string) => {
				const dataLines = block
					.split('\n')
					.map((line) => line.replace(/\r$/, ''))
					.filter((line) => line.startsWith('data:'));
				if (dataLines.length === 0) return;
				const raw = dataLines.map((line) => line.slice(5).trimStart()).join('\n');
				let payload: any;
				try {
					payload = JSON.parse(raw);
				} catch {
					return;
				}
				if (payload.type === 'status') {
					pdfProgressStatus = payload.message || '';
					if (pdfLiveOutput && !pdfLiveOutput.endsWith('\n\n')) {
						pdfLiveOutput += '\n\n';
					}
				} else if (payload.type === 'token') {
					const text = typeof payload.text === 'string' ? payload.text : '';
					if (!text) return;
					pdfStreamedChunks++;
					const kind = payload.kind || 'content';
					if (lastPdfStreamKind && lastPdfStreamKind !== kind && pdfLiveOutput) {
						pdfLiveOutput += '\n';
					}
					lastPdfStreamKind = kind;
					const next = pdfLiveOutput + text;
					pdfLiveOutput = next.length > 20_000 ? next.slice(-20_000) : next;
				} else if (payload.type === 'result') {
					receivedResult = true;
					applyResult(payload.data);
				} else if (payload.type === 'error') {
					streamError = payload.error?.message || 'Failed to extract transactions from statement PDF';
				}
			};

			while (!streamError) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				let boundary: number;
				while ((boundary = buffer.indexOf('\n\n')) !== -1) {
					const block = buffer.slice(0, boundary);
					buffer = buffer.slice(boundary + 2);
					handleEventBlock(block);
					if (streamError) break;
				}
			}
			if (streamError) {
				await reader.cancel().catch(() => {});
				pdfError = streamError;
				return;
			}
			buffer += decoder.decode();
			if (buffer.trim()) handleEventBlock(buffer);
			if (!receivedResult) {
				pdfError = 'Statement extraction ended without a result';
			}
		} catch (error) {
			console.error('Failed to extract statement PDF:', error);
			pdfError = 'Failed to extract transactions from statement PDF';
		} finally {
			extractingPdf = false;
		}
	}

	async function handlePdfImport() {
		if (!accountId || importing) return;
		const selected = pdfRows.filter((row) => row.selected);
		if (selected.length === 0) {
			pdfError = 'Select at least one transaction to import';
			return;
		}
		pdfError = '';
		importing = true;
		try {
			await onpdfimport?.({
				accountId,
				transactions: selected.map((row) => row.transaction),
				enrichWithAi
			});
		} finally {
			importing = false;
		}
	}

	function getSelectedPdfCount(): number {
		return pdfRows.filter((row) => row.selected).length;
	}

	function reset() {
		file = null;
		csvData = [];
		headers = [];
		previewRows = [];
		step = 'upload';
		columnMapping = {};
		hasHeader = true;
		enrichWithAi = true;
		checkingMatches = false;
		matchPreview = null;
		matchError = '';
		pdfFileName = '';
		extractingPdf = false;
		pdfError = '';
		pdfRows = [];
		pdfSummary = null;
		pdfModel = null;
		pdfProgressStatus = '';
		pdfLiveOutput = '';
		pdfStreamedChunks = 0;
		lastPdfStreamKind = '';
	}

	function handleClose() {
		if (extractingPdf || importing) return;
		reset();
		onclose?.();
	}

	let wasOpen = false;
	$effect(() => {
		if (open) {
			wasOpen = true;
		} else if (wasOpen) {
			wasOpen = false;
			reset();
		}
	});
</script>

<Modal bind:open={open} title="Import Transactions" onclose={handleClose} closeOnBackdrop={false} disableClose={extractingPdf || importing}>
	{#snippet children()}
		{#if step === 'upload'}
			<div class="space-y-4">
				<div>
					<p class="text-sm text-gray-600 mb-4">
						Import transactions for <strong>{accountName}</strong> from a CSV file or a PDF
						bank/credit card statement. Each transaction will be created with one line item.
					</p>
				</div>

				<div class="border-2 border-dashed border-gray-300 rounded-lg p-8 text-center">
					<input
						type="file"
						accept=".csv,text/csv,.pdf,application/pdf"
						onchange={handleFileSelect}
						class="hidden"
						id="csv-upload"
					/>
					<label for="csv-upload" class="cursor-pointer">
						<svg class="mx-auto h-12 w-12 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
							<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12" />
						</svg>
						<p class="mt-2 text-sm text-gray-600">
							<span class="font-medium text-blue-600 hover:text-blue-500">Click to upload</span>
							or drag and drop
						</p>
						<p class="text-xs text-gray-500 mt-1">CSV files or PDF statements</p>
					</label>
				</div>

				<div class="flex items-center">
					<input
						type="checkbox"
						id="has-header"
						bind:checked={hasHeader}
						class="h-4 w-4 text-blue-600 border-gray-300 rounded"
					/>
					<label for="has-header" class="ml-2 text-sm text-gray-700">
						First row contains column headers
					</label>
				</div>
			</div>
		{:else if step === 'mapping'}
			<div class="space-y-4">
				{#if importing}
					<div class="flex items-center gap-3 rounded-md border border-indigo-200 bg-indigo-50 p-4">
						<div class="inline-block animate-spin rounded-full h-5 w-5 border-b-2 border-indigo-600"></div>
						<p class="text-sm text-indigo-800">
							Importing transactions, matching receipts, and applying auto-categorization...
						</p>
					</div>
				{/if}
				<div>
					<h3 class="text-sm font-medium text-gray-900 mb-2">Map CSV Columns to Fields</h3>
					<p class="text-xs text-gray-500">
						Select which field each column should map to. Date and Amount are required.
					</p>
				</div>

				<!-- Column Mapping -->
				<div class="max-h-96 overflow-y-auto border border-gray-200 rounded-lg">
					<table class="min-w-full divide-y divide-gray-200">
						<thead class="bg-gray-50 sticky top-0">
							<tr>
								<th class="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">CSV Column</th>
								<th class="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">Map To</th>
								<th class="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">Sample Data</th>
							</tr>
						</thead>
						<tbody class="bg-white divide-y divide-gray-200">
							{#each headers as header, index}
								<tr>
									<td class="px-4 py-2 text-sm font-medium text-gray-900">
										{header}
									</td>
									<td class="px-4 py-2">
										<select
											bind:value={columnMapping[index.toString()]}
											onchange={() => {
												matchPreview = null;
												matchError = '';
											}}
											class="block w-full px-3 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500"
										>
											{#each availableFields as field}
												<option value={field.value}>{field.label}</option>
											{/each}
										</select>
									</td>
									<td class="px-4 py-2 text-sm text-gray-600 truncate max-w-xs">
										{previewRows[0]?.[index] || '-'}
									</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>

				<label class="flex items-start gap-3 text-sm text-gray-700">
					<input
						type="checkbox"
						bind:checked={enrichWithAi}
						class="mt-0.5 h-4 w-4 text-blue-600 border-gray-300 rounded"
					/>
					<span>
						Auto-categorize and tag imported transactions
						<span class="block text-xs text-gray-500">
							Matching historical categories/tags are applied immediately, then AI enrichment runs in the background when enabled in Settings. Explicit categories/tags/multi-currency values are kept.
						</span>
					</span>
				</label>

				<div class="rounded-lg border border-gray-200 p-4 space-y-3">
					<div class="flex flex-wrap items-center justify-between gap-2">
						<div>
							<h3 class="text-sm font-medium text-gray-900">Likely Receipt Matches</h3>
							<p class="text-xs text-gray-500">
								Checks pending receipts against these rows using date, counterparty, and amounts
								when the account and receipt currencies match.
							</p>
						</div>
						<Button variant="outline" size="small" onclick={checkMatches} disabled={checkingMatches}>
							{checkingMatches ? 'Checking...' : 'Check Matches'}
						</Button>
					</div>

					{#if matchError}
						<p class="text-sm text-red-600">{matchError}</p>
					{/if}

					{#if matchPreview}
						{#if matchPreview.summary.rows_with_likely_matches === 0}
							<p class="text-sm text-gray-600">No likely receipt matches found for these rows.</p>
						{:else}
							<p class="text-sm text-gray-700">
								Found likely receipt matches for
								<strong>{matchPreview.summary.rows_with_likely_matches}</strong>
								of {matchPreview.summary.valid_rows} valid rows.
							</p>
							<div class="max-h-72 overflow-y-auto space-y-2">
								{#each matchPreview.rows.filter((row) => row.likely_matches.length > 0) as checkedRow}
									{#if checkedRow.parsed}
										<div class="rounded-md border border-gray-200 p-3">
											<p class="text-sm font-medium text-gray-900">
												Row {checkedRow.row_number} · {checkedRow.parsed.counterparty || 'Unknown counterparty'}
												· {((checkedRow.parsed.amount_cents) / 100).toFixed(2)} {checkedRow.parsed.currency}
												· {checkedRow.parsed.transaction_date.slice(0, 10)}
											</p>
											<div class="mt-2 space-y-2">
												{#each checkedRow.likely_matches as match}
													<div class="rounded border border-gray-100 bg-gray-50 p-2 text-xs text-gray-700">
														<p class="font-medium text-gray-900">
															{match.receipt_filename}
															{match.item_index > 0 ? ` (item ${match.item_index + 1})` : ''}
															· {match.extracted.merchant || 'Unknown merchant'}
															{#if match.extracted.total_cents !== null}
																· {((match.extracted.total_cents) / 100).toFixed(2)} {match.extracted.currency || ''}
															{/if}
															· {match.extracted.date || 'No date'}
														</p>
														<p class="mt-1">
															Score {match.score} ({match.confidence}) · {match.reasons.join('; ')}
														</p>
														{#if match.mismatches.length > 0}
															<p class="mt-1 text-amber-700">{match.mismatches.join('; ')}</p>
														{/if}
													</div>
												{/each}
											</div>
										</div>
									{/if}
								{/each}
							</div>
						{/if}
					{/if}
				</div>

				<!-- Preview -->
				<div>
					<h3 class="text-sm font-medium text-gray-900 mb-2">Preview (First 5 Rows)</h3>
					<div class="overflow-x-auto border border-gray-200 rounded-lg">
						<table class="min-w-full divide-y divide-gray-200 text-xs">
							<thead class="bg-gray-50">
								<tr>
									{#each headers as header}
										<th class="px-3 py-2 text-left text-xs font-medium text-gray-500">
											{header}
										</th>
									{/each}
								</tr>
							</thead>
							<tbody class="bg-white divide-y divide-gray-200">
								{#each previewRows as row}
									<tr>
										{#each row as cell}
											<td class="px-3 py-2 text-gray-600 whitespace-nowrap">{cell}</td>
										{/each}
									</tr>
								{/each}
							</tbody>
						</table>
					</div>
				</div>
			</div>
		{:else if step === 'pdf-preview'}
			<div class="space-y-4">
				<div>
					<h3 class="text-sm font-medium text-gray-900">Statement: {pdfFileName}</h3>
					<p class="text-xs text-gray-500">
						Review the transactions extracted from the PDF. Rows with a high-confidence
						matching existing transaction are skipped by default to avoid duplicates.
					</p>
				</div>

				{#if extractingPdf}
					<div class="rounded-md border border-indigo-200 bg-indigo-50 p-4">
						<div class="flex items-start gap-3">
							<div class="mt-0.5 inline-block animate-spin rounded-full h-5 w-5 border-b-2 border-indigo-600"></div>
							<div class="min-w-0 flex-1">
								<p class="text-sm font-medium text-indigo-900">
									{pdfProgressStatus || 'Reading the statement PDF and converting it into transactions...'}
								</p>
								<p class="text-xs text-indigo-700 mt-1">
									This can take a while for larger statements. Please keep this dialog open.
								</p>
							</div>
						</div>
						{#if pdfLiveOutput}
							<pre
								bind:this={streamOutputEl}
								class="mt-3 max-h-56 overflow-y-auto rounded-md bg-gray-900 p-3 text-xs leading-relaxed text-gray-100 whitespace-pre-wrap break-words"
							>{pdfLiveOutput}</pre>
							<p class="mt-1 text-xs text-indigo-700">
								Live model stream · {pdfStreamedChunks} update{pdfStreamedChunks === 1 ? '' : 's'}
							</p>
						{/if}
					</div>
				{/if}

				{#if importing}
					<div class="flex items-start gap-3 rounded-md border border-indigo-200 bg-indigo-50 p-4">
						<div class="mt-0.5 inline-block animate-spin rounded-full h-5 w-5 border-b-2 border-indigo-600"></div>
						<div>
							<p class="text-sm font-medium text-indigo-900">
								Importing selected transactions...
							</p>
							<p class="text-xs text-indigo-700 mt-1">
								Creating transactions, matching receipts, and applying auto-categorization.
							</p>
						</div>
					</div>
				{/if}

				{#if pdfError}
					<div class="p-3 bg-red-50 border border-red-200 rounded-md space-y-2">
						<p class="text-sm text-red-600">{pdfError}</p>
						{#if pdfLiveOutput && !extractingPdf}
							<details class="text-xs text-gray-700">
								<summary class="cursor-pointer font-medium">Show model output</summary>
								<pre class="mt-2 max-h-56 overflow-y-auto rounded-md bg-gray-900 p-3 text-xs text-gray-100 whitespace-pre-wrap break-words">{pdfLiveOutput.slice(-8000)}</pre>
							</details>
						{/if}
						{#if file && !extractingPdf && !importing}
							<Button variant="outline" size="small" onclick={() => handlePdfFile(file!)}>
								Retry Extraction
							</Button>
						{/if}
					</div>
				{/if}

				{#if !extractingPdf && pdfSummary}
					<div class="rounded-md border border-gray-200 bg-gray-50 p-3 text-sm text-gray-700 space-y-1">
						<p>
							Extracted <strong>{pdfSummary.total_transactions}</strong> transaction{pdfSummary.total_transactions === 1 ? '' : 's'}
							{#if pdfModel} with {pdfModel}{/if}.
						</p>
						{#if pdfSummary.rows_with_existing_matches > 0}
							<p class="text-amber-800">
								{pdfSummary.rows_with_existing_matches} row{pdfSummary.rows_with_existing_matches === 1 ? '' : 's'}
								likely match existing transaction{pdfSummary.rows_with_existing_matches === 1 ? '' : 's'}
								({pdfSummary.rows_with_high_confidence_existing_matches} high confidence).
							</p>
						{/if}
						{#if pdfSummary.rows_with_receipt_matches > 0}
							<p class="text-indigo-800">
								{pdfSummary.rows_with_receipt_matches} row{pdfSummary.rows_with_receipt_matches === 1 ? '' : 's'}
								match pending receipt{pdfSummary.rows_with_receipt_matches === 1 ? '' : 's'}.
							</p>
						{/if}
					</div>

					<label class="flex items-start gap-3 text-sm text-gray-700">
						<input
							type="checkbox"
							bind:checked={enrichWithAi}
							disabled={importing}
							class="mt-0.5 h-4 w-4 text-blue-600 border-gray-300 rounded disabled:opacity-50"
						/>
						<span>
							Auto-categorize and tag imported transactions
							<span class="block text-xs text-gray-500">
								Matching historical categories/tags are applied immediately, then AI enrichment runs in the background when enabled in Settings.
							</span>
						</span>
					</label>

					<div class="max-h-[45vh] overflow-y-auto space-y-2">
						{#each pdfRows as row}
							<div class="rounded-md border border-gray-200 p-3 space-y-2">
								<div class="flex flex-wrap items-start justify-between gap-3">
									<label class="flex items-start gap-2 cursor-pointer">
										<input
											type="checkbox"
											bind:checked={row.selected}
											disabled={importing}
											class="mt-0.5 h-4 w-4 text-blue-600 border-gray-300 rounded disabled:opacity-50"
										/>
										<span class="text-sm text-gray-900">
											<span class="font-medium">
												{row.transaction.counterparty || row.transaction.description || 'Unknown counterparty'}
											</span>
											<span class="block text-xs text-gray-500 mt-0.5">
												{row.transaction.transaction_date} ·
												{row.transaction.amount_cents < 0 ? '-' : ''}{((Math.abs(row.transaction.amount_cents)) / 100).toFixed(2)}
												{accountCurrency || ''}
												{#if row.transaction.receipt_currency && row.transaction.receipt_total_cents !== null}
													· {((row.transaction.receipt_total_cents) / 100).toFixed(2)}
													{row.transaction.receipt_currency}
												{/if}
												· {Math.round(row.transaction.confidence * 100)}% confidence
											</span>
										</span>
									</label>
									<span class="text-xs text-gray-500">Row {row.row_number}</span>
								</div>

								{#if row.transaction.description || row.transaction.memo || row.transaction.reference}
									<p class="text-xs text-gray-600">
										{[row.transaction.description, row.transaction.memo, row.transaction.reference]
											.filter(Boolean)
											.join(' · ')}
									</p>
								{/if}

								{#if row.existing_matches.length > 0}
									<div class="rounded border border-amber-200 bg-amber-50 p-2 space-y-1">
										<p class="text-xs font-medium text-amber-900">Likely existing transaction matches</p>
										{#each row.existing_matches as match}
											<p class="text-xs text-amber-800">
												#{match.transaction.id} · {match.transaction.transaction_date.slice(0, 10)} ·
												{match.transaction.counterparty || 'Unknown'} ·
												{((Math.abs(match.transaction.total_cents)) / 100).toFixed(2)}
												{match.transaction.account_currency} · {match.transaction.account_name}
												· score {match.score} ({match.confidence}) · {match.reasons.join('; ')}
												{#if match.mismatches.length > 0}
													· {match.mismatches.join('; ')}
												{/if}
											</p>
										{/each}
										{#if row.suggested_skip}
											<p class="text-xs text-amber-900">
												Skipped by default. Check the box above to create a new transaction anyway.
											</p>
										{/if}
									</div>
								{/if}

								{#if row.likely_receipt_matches.length > 0}
									<div class="rounded border border-indigo-200 bg-indigo-50 p-2 space-y-1">
										<p class="text-xs font-medium text-indigo-900">Likely pending receipt matches</p>
										{#each row.likely_receipt_matches as match}
											<p class="text-xs text-indigo-800">
												{match.receipt_filename}
												{match.item_index > 0 ? ` (item ${match.item_index + 1})` : ''}
												· {match.extracted.merchant || 'Unknown merchant'}
												{#if match.extracted.total_cents !== null}
													· {((match.extracted.total_cents) / 100).toFixed(2)}
													{match.extracted.currency || ''}
												{/if}
												· {match.extracted.date || 'No date'} · score {match.score}
												({match.confidence}) · {match.reasons.join('; ')}
											</p>
										{/each}
									</div>
								{/if}
							</div>
						{/each}
					</div>
				{/if}
			</div>
		{/if}
	{/snippet}

	{#snippet footer()}
		{#if step === 'mapping' || step === 'pdf-preview'}
			<Button
				variant="outline"
				disabled={extractingPdf || importing}
				onclick={() => { if (step === 'pdf-preview') { reset(); } else { step = 'upload'; } }}
			>
				Back
			</Button>
		{/if}
		<Button variant="outline" disabled={extractingPdf || importing} onclick={handleClose}>
			Cancel
		</Button>
		{#if step === 'mapping'}
			<Button variant="primary" onclick={handleImport} disabled={importing}>
				{importing ? 'Importing...' : 'Import Transactions'}
			</Button>
		{:else if step === 'pdf-preview'}
			<Button
				variant="primary"
				onclick={handlePdfImport}
				disabled={extractingPdf || importing || getSelectedPdfCount() === 0}
			>
				{importing
					? 'Importing...'
					: `Import Selected (${getSelectedPdfCount()})`}
			</Button>
		{/if}
	{/snippet}
</Modal>
