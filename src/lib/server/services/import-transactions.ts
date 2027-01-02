import type { Database } from '$lib/server/db';
import { TransactionRepository } from '$lib/server/repositories/transactions';
import { AccountRepository } from '$lib/server/repositories/accounts';
import { ReceiptRepository } from '$lib/server/repositories/receipts';
import { CategoryRepository } from '$lib/server/repositories/categories';
import { TagRepository } from '$lib/server/repositories/tags';
import { AiTransactionAnalysisRepository } from '$lib/server/repositories/ai-analyses';
import { AccountingService } from '$lib/server/services/accounting';
import { AiSettingsService } from '$lib/server/services/ai-settings';
import { kickEnrichmentWorker } from '$lib/server/services/enrichment';
import type { ParsedImportRow } from '$lib/server/services/import-parsing';
import {
	ImportMatchService,
	type ImportLikelyReceiptMatch
} from '$lib/server/services/import-matching';
import {
	applyImportAutoClassification,
	loadImportHistory
} from '$lib/server/services/import-auto-classify';
import { ReceiptMatchingService } from '$lib/server/services/receipt-matching';

export interface ImportRowLikelyMatch {
	transactionId: number;
	rowNumber: number;
	counterparty: string | null;
	amountCents: number;
	currency: string | null;
	likelyMatches: ImportLikelyReceiptMatch[];
}

export interface ImportResult {
	success: number;
	failed: number;
	errors: string[];
	transactionIds: number[];
	queued: number;
	matchedRows: number;
	likelyMatches: ImportRowLikelyMatch[];
}

export interface ImportParsedEntry {
	rowNumber: number;
	parsed: ParsedImportRow | null;
	error?: string;
}

export async function importParsedRows(
	db: Database,
	accountId: number,
	entries: ImportParsedEntry[],
	options: { enrichWithAi?: boolean } = {}
): Promise<ImportResult> {
	const result: ImportResult = {
		success: 0,
		failed: 0,
		errors: [],
		transactionIds: [],
		queued: 0,
		matchedRows: 0,
		likelyMatches: []
	};

	const transactionRepo = new TransactionRepository(db);
	const categoryRepo = new CategoryRepository(db);
	const tagRepo = new TagRepository(db);
	const analysisRepo = new AiTransactionAnalysisRepository(db);
	const receiptRepo = new ReceiptRepository(db);
	const receiptMatchingService = new ReceiptMatchingService(db);
	const accountingService = new AccountingService();
	const account = await new AccountRepository(db).findById(accountId);
	const importMatchService = account ? new ImportMatchService(db) : null;

	let aiEnabled = false;
	if (options.enrichWithAi !== false) {
		try {
			aiEnabled = (await new AiSettingsService(db).getPublicSettings()).enabled;
		} catch (error) {
			console.error('Failed to check AI settings during import:', error);
			aiEnabled = false;
		}
	}

	let categoriesCache: Awaited<ReturnType<CategoryRepository['findAll']>> | null = null;
	let tagsCache: Awaited<ReturnType<TagRepository['findAll']>> | null = null;
	let importHistory: ReturnType<typeof loadImportHistory> = [];
	try {
		importHistory = loadImportHistory(db);
	} catch (error) {
		console.error('Failed to load historical transactions for import auto-classification:', error);
	}

	for (const entry of entries) {
		const rowNum = entry.rowNumber;
		if (!entry.parsed) {
			result.errors.push(`Row ${rowNum}: ${entry.error ?? 'Invalid row'}`);
			result.failed++;
			continue;
		}
		const parsed = entry.parsed;

		try {
			const {
				transaction_date: transactionDate,
				amount_cents: amountCents,
				counterparty,
				receipt_currency: receiptCurrency,
				receipt_total_cents: receiptTotalCents,
				exchange_rate_thousandths: exchangeRateThousandths,
				reference,
				memo,
				category_name: categoryName,
				tags: tagNames,
				description
			} = parsed;

			// Find or skip category
			let categoryId: number | null = null;
			if (categoryName) {
				if (!categoriesCache) categoriesCache = await categoryRepo.findAll({ limit: 1000 });
				const category = categoriesCache.items.find(
					(c) => c.name.toLowerCase() === categoryName.toLowerCase()
				);
				if (category) {
					categoryId = category.id!;
				}
			}

			// Parse tags
			const tagIds: number[] = [];
			if (tagNames.length > 0) {
				if (!tagsCache) tagsCache = await tagRepo.findAll({ limit: 1000 });
				const allTags = tagsCache;
				tagNames.forEach((tagName) => {
					const tag = allTags.items.find(
						(t) => t.name.toLowerCase() === tagName.toLowerCase()
					);
					if (tag && tag.id) {
						tagIds.push(tag.id);
					}
				});
			}

			// Create transaction
			const transactionData = {
				transaction_date: transactionDate,
				account_id: accountId,
				counterparty: counterparty || null,
				total_cents: amountCents,
				receipt_currency: receiptCurrency,
				receipt_total_cents: receiptTotalCents,
				exchange_rate_thousandths: exchangeRateThousandths,
				reference: reference || null,
				memo: memo || null,
				status: 'posted' as const
			};

			// Create single line
			const lines = [
				{
					category_id: categoryId,
					description: description || null,
					amount_cents: receiptTotalCents ? receiptTotalCents : amountCents
				}
			];

			// Validate transaction
			const validation = accountingService.validateTransactionTotal(
				lines,
				transactionData.total_cents,
				transactionData.receipt_total_cents,
				transactionData.receipt_currency,
				transactionData.exchange_rate_thousandths
			);

			if (!validation.valid) {
				result.errors.push(`Row ${rowNum}: ${validation.error}`);
				result.failed++;
				continue;
			}

			// Create transaction
			const transaction = await transactionRepo.create(transactionData, lines);
			if (transaction.id) result.transactionIds.push(transaction.id);

			// Add tags if any
			if (tagIds.length > 0 && transaction.id) {
				for (const tagId of tagIds) {
					await transactionRepo.addTag(transaction.id, tagId);
				}
			}

			// Best-effort deterministic categorization/tagging from historical transactions.
			// Works immediately even if AI is disabled or unavailable; AI enrichment can still add more later.
			if (transaction.id) {
				try {
					applyImportAutoClassification(db, transaction.id, parsed, importHistory);
				} catch (error) {
					console.error(
						`Failed to auto-categorize/tag imported row ${rowNum} from history:`,
						error
					);
				}
			}

			// Queue AI enrichment without blocking/failing the import.
			if (aiEnabled && transaction.id) {
				try {
					await analysisRepo.enqueue(transaction.id);
					result.queued++;
				} catch (error) {
					console.error('Failed to queue AI enrichment for imported transaction:', error);
				}
			}

			// Look for pending receipts that likely match this imported transaction.
			// Matching failures must never fail the import.
			if (account && importMatchService && transaction.id) {
				try {
					const likelyMatches = await importMatchService.findLikelyMatches(
						parsed,
						account
					);
					if (likelyMatches.length > 0) {
						result.matchedRows++;
						result.likelyMatches.push({
							transactionId: transaction.id,
							rowNumber: rowNum,
							counterparty,
							amountCents,
							currency: account.currency,
							likelyMatches
						});
						const seenItems = new Set<number>();
						for (const match of likelyMatches) {
							if (seenItems.has(match.item_id)) continue;
							seenItems.add(match.item_id);
							const item = await receiptRepo.findItem(match.receipt_id, match.item_id);
							if (!item || item.status !== 'pending') continue;
							const refreshedMatches = await receiptMatchingService.findMatches(
								match.extracted
							);
							await receiptRepo.updateItem(item.id, {
								matches_json: JSON.stringify(refreshedMatches)
							});
						}
					}
				} catch (error) {
					console.error(
						`Failed to match imported row ${rowNum} against pending receipts:`,
						error
					);
				}
			}

			result.success++;
		} catch (error) {
			console.error(`Error importing row ${rowNum}:`, error);
			result.errors.push(
				`Row ${rowNum}: ${error instanceof Error ? error.message : 'Unknown error'}`
			);
			result.failed++;
		}
	}

	if (result.queued > 0) {
		kickEnrichmentWorker(db);
	}

	return result;
}
