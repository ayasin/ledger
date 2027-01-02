import { z } from 'zod';
import type { Database } from '$lib/server/db';
import type { TransactionLineRow } from '$lib/server/db/mappers';
import type {
	AiTransactionAnalysis,
	Transaction,
	TransactionLine
} from '$lib/server/db/schema';
import { AiTransactionAnalysisRepository } from '$lib/server/repositories/ai-analyses';
import { CategoryRepository } from '$lib/server/repositories/categories';
import { TagRepository } from '$lib/server/repositories/tags';
import { TransactionLinkRepository } from '$lib/server/repositories/transaction-links';
import { TransactionRepository } from '$lib/server/repositories/transactions';
import { AccountRepository } from '$lib/server/repositories/accounts';
import { AiService, type ToolDefinition } from '$lib/server/services/ai';
import { PatternService, type PatternContext } from '$lib/server/services/patterns';
import {
	ExchangeRateService,
	type SameDayRateEvidence
} from '$lib/server/services/exchange-rate';
import { MultiCurrencyValidationService } from '$lib/server/services/multi-currency';
import {
	FeeAssociationService,
	type FeeAssociationContext
} from '$lib/server/services/fee-association';

const AUTO_APPLY_CONFIDENCE = 0.85;
const MULTI_CURRENCY_AUTO_APPLY_CONFIDENCE = 0.9;
const MAX_ATTEMPTS = 3;

const lineSuggestionSchema = z.object({
	line_id: z.number().int().positive(),
	category_id: z.number().int().positive(),
	confidence: z.number().min(0).max(1),
	rationale: z.string().max(1000)
});

const tagSuggestionSchema = z.object({
	tag_id: z.number().int().positive(),
	confidence: z.number().min(0).max(1),
	rationale: z.string().max(1000)
});

const newTagSuggestionSchema = z.object({
	name: z.string().trim().min(1).max(100),
	confidence: z.number().min(0).max(1),
	rationale: z.string().max(1000)
});

const multiCurrencySuggestionSchema = z.object({
	receipt_currency: z
		.string()
		.trim()
		.length(3)
		.transform((value) => value.toUpperCase()),
	exchange_rate_thousandths: z.number().int().positive(),
	receipt_total_cents: z.number().int().positive().nullable(),
	confidence: z.number().min(0).max(1),
	rationale: z.string().max(1000)
});

const feeSuggestionSchema = z.object({
	is_fee: z.boolean(),
	applies_to_transaction_id: z.number().int().positive().nullable(),
	confidence: z.number().min(0).max(1),
	rationale: z.string().max(1000)
});

const transactionEnrichmentSchema = z.object({
	transaction_id: z.number().int().positive(),
	category_suggestions: z.array(lineSuggestionSchema).max(20),
	tag_suggestions: z.array(tagSuggestionSchema).max(20),
	new_tag_suggestions: z.array(newTagSuggestionSchema).max(10),
	multi_currency_suggestion: multiCurrencySuggestionSchema.nullable(),
	fee_suggestion: feeSuggestionSchema.nullable()
});

const batchEnrichmentSchema = z.object({
	results: z.array(transactionEnrichmentSchema).max(50)
});

export const ENRICHMENT_TOOL: ToolDefinition = {
	type: 'function',
	function: {
		name: 'submit_transaction_enrichment',
		description: 'Submit enrichment suggestions for all provided transactions.',
		parameters: {
			type: 'object',
			additionalProperties: false,
			required: ['results'],
			properties: {
				results: {
					type: 'array',
					items: {
						type: 'object',
						additionalProperties: false,
						required: [
							'transaction_id',
							'category_suggestions',
							'tag_suggestions',
							'new_tag_suggestions',
							'multi_currency_suggestion',
							'fee_suggestion'
						],
						properties: {
							transaction_id: { type: 'integer' },
							category_suggestions: {
								type: 'array',
								items: {
									type: 'object',
									additionalProperties: false,
									required: ['line_id', 'category_id', 'confidence', 'rationale'],
									properties: {
										line_id: { type: 'integer' },
										category_id: { type: 'integer' },
										confidence: { type: 'number', minimum: 0, maximum: 1 },
										rationale: { type: 'string' }
									}
								}
							},
							tag_suggestions: {
								type: 'array',
								items: {
									type: 'object',
									additionalProperties: false,
									required: ['tag_id', 'confidence', 'rationale'],
									properties: {
										tag_id: { type: 'integer' },
										confidence: { type: 'number', minimum: 0, maximum: 1 },
										rationale: { type: 'string' }
									}
								}
							},
							new_tag_suggestions: {
								type: 'array',
								items: {
									type: 'object',
									additionalProperties: false,
									required: ['name', 'confidence', 'rationale'],
									properties: {
										name: { type: 'string' },
										confidence: { type: 'number', minimum: 0, maximum: 1 },
										rationale: { type: 'string' }
									}
								}
							},
							multi_currency_suggestion: {
								type: ['object', 'null'],
								additionalProperties: false,
								required: [
									'receipt_currency',
									'exchange_rate_thousandths',
									'receipt_total_cents',
									'confidence',
									'rationale'
								],
								properties: {
									receipt_currency: { type: 'string' },
									exchange_rate_thousandths: { type: 'integer' },
									receipt_total_cents: { type: ['integer', 'null'] },
									confidence: { type: 'number', minimum: 0, maximum: 1 },
									rationale: { type: 'string' }
								}
							},
							fee_suggestion: {
								type: ['object', 'null'],
								additionalProperties: false,
								required: ['is_fee', 'applies_to_transaction_id', 'confidence', 'rationale'],
								properties: {
									is_fee: { type: 'boolean' },
									applies_to_transaction_id: { type: ['integer', 'null'] },
									confidence: { type: 'number', minimum: 0, maximum: 1 },
									rationale: { type: 'string' }
								}
							}
						}
					}
				}
			}
		}
	}
};

export interface SuggestionBase {
	key: string;
	confidence: number;
	rationale: string;
	status: 'pending' | 'applied' | 'rejected';
}

export type SuggestionItem =
	| (SuggestionBase & {
			type: 'category';
			line_id: number;
			category_id: number;
			category_name?: string;
	  })
	| (SuggestionBase & { type: 'tag'; tag_id: number; tag_name?: string })
	| (SuggestionBase & { type: 'new_tag'; name: string })
	| (SuggestionBase & {
			type: 'multi_currency';
			receipt_currency: string;
			exchange_rate_thousandths: number;
			receipt_total_cents: number;
			estimated: true;
	  })
	| (SuggestionBase & {
			type: 'fee_link';
			applies_to_transaction_id: number | null;
			target_transaction?: {
				id: number;
				date: string;
				account_id: number;
				counterparty: string | null;
				total_cents: number;
			};
	  });

export interface StoredSuggestions {
	version: 1;
	model: string | null;
	suggestions: SuggestionItem[];
}

export interface EnrichmentContext {
	transaction: {
		id: number;
		date: string;
		account_id: number;
		account_name: string;
		account_currency: string;
		counterparty: string | null;
		total_cents: number;
		receipt_currency: string | null;
		receipt_total_cents: number | null;
		exchange_rate_thousandths: number | null;
		reference: string | null;
		memo: string | null;
		status: string;
		existing_tag_ids: number[];
		lines: Array<{
			id: number;
			description: string | null;
			amount_cents: number;
			category_id: number | null;
		}>;
	};
	patterns: PatternContext;
	same_day_rate_evidence: SameDayRateEvidence | null;
	fee_context: FeeAssociationContext | null;
}

export interface ReviewAnalysisView {
	id: number;
	transactionId: number;
	status: AiTransactionAnalysis['status'];
	model: string | null;
	error: string | null;
	approvedAt: Date | null;
	createdAt: Date;
	updatedAt: Date;
	suggestions: StoredSuggestions | null;
	transaction: {
		id: number;
		date: string;
		account_id: number;
		counterparty: string | null;
		total_cents: number;
		receipt_currency: string | null;
		receipt_total_cents: number | null;
		lines: TransactionLine[];
		tags: Array<{ id: number; name: string; color: string | null }>;
	} | null;
}

export class ReviewError extends Error {
	constructor(
		message: string,
		public status = 400,
		public code?: string
	) {
		super(message);
		this.name = 'ReviewError';
	}
}

function parseStoredSuggestions(value: string | null): StoredSuggestions | null {
	if (!value) return null;
	try {
		const parsed = JSON.parse(value);
		if (parsed && Array.isArray(parsed.suggestions)) return parsed as StoredSuggestions;
		return null;
	} catch {
		return null;
	}
}

export class EnrichmentService {
	private analyses: AiTransactionAnalysisRepository;
	private transactions: TransactionRepository;
	private links: TransactionLinkRepository;
	private categories: CategoryRepository;
	private tags: TagRepository;
	private accounts: AccountRepository;
	private patterns: PatternService;
	private rates: ExchangeRateService;
	private fees: FeeAssociationService;
	private multiCurrency: MultiCurrencyValidationService;
	private ai: AiService;

	constructor(
		private db: Database,
		options: { aiService?: AiService } = {}
	) {
		this.analyses = new AiTransactionAnalysisRepository(db);
		this.transactions = new TransactionRepository(db);
		this.links = new TransactionLinkRepository(db);
		this.categories = new CategoryRepository(db);
		this.tags = new TagRepository(db);
		this.accounts = new AccountRepository(db);
		this.patterns = new PatternService(db);
		this.rates = new ExchangeRateService(db);
		this.fees = new FeeAssociationService(db);
		this.multiCurrency = new MultiCurrencyValidationService();
		this.ai = options.aiService ?? new AiService(db);
	}

	private async buildContext(transactionId: number): Promise<EnrichmentContext | null> {
		const full = await this.transactions.findById(transactionId);
		if (!full) return null;
		const account = await this.accounts.findById(full.account_id);
		const patterns = await this.patterns.getContext(transactionId);
		const hasMultiCurrency =
			Boolean(full.receipt_currency) ||
			full.receipt_total_cents !== null ||
			full.exchange_rate_thousandths !== null;
		const sameDayRateEvidence = hasMultiCurrency
			? null
			: await this.rates.getSameDayRateEvidence(full.account_id, full.transaction_date, {
					excludeTransactionId: full.id
				});
		const feeContext = await this.fees.getFeeContext(transactionId);

		return {
			transaction: {
				id: full.id,
				date: full.transaction_date.toISOString(),
				account_id: full.account_id,
				account_name: account?.name ?? '',
				account_currency: account?.currency ?? 'USD',
				counterparty: full.counterparty,
				total_cents: full.total_cents,
				receipt_currency: full.receipt_currency,
				receipt_total_cents: full.receipt_total_cents,
				exchange_rate_thousandths: full.exchange_rate_thousandths,
				reference: full.reference,
				memo: full.memo,
				status: full.status,
				existing_tag_ids: (full.tags ?? []).map((tag) => tag.id),
				lines: full.lines.map((line) => ({
					id: line.id,
					description: line.description,
					amount_cents: line.amount_cents,
					category_id: line.category_id
				}))
			},
			patterns,
			same_day_rate_evidence: sameDayRateEvidence,
			fee_context: feeContext
		};
	}

	private async buildBatchContext(transactionIds: number[]) {
		const contexts = (await Promise.all(transactionIds.map((id) => this.buildContext(id)))).filter(
			(context): context is EnrichmentContext => context !== null
		);
		const categories = await this.categories.findAll({ limit: 1000, status: 'active' });
		const tags = await this.tags.findAll({ limit: 1000 });
		const accounts = await this.accounts.findAll({ limit: 1000 });
		return {
			transactions: contexts.map((context) => ({
				transaction: context.transaction,
				patterns: context.patterns,
				same_day_rate_evidence: context.same_day_rate_evidence,
				fee_context: context.fee_context
			})),
			allowed: {
				categories: categories.items.map((category) => ({
					id: category.id,
					name: category.name,
					parent_id: category.parent_id
				})),
				tags: tags.items.map((tag) => ({ id: tag.id, name: tag.name })),
				accounts: accounts.items.map((account) => ({
					id: account.id,
					name: account.name,
					code: account.code,
					currency: account.currency
				}))
			}
		};
	}

	private async buildSuggestions(
		transaction: Transaction & { lines: TransactionLine[]; tags?: Array<{ id: number }> },
		context: EnrichmentContext,
		aiResult: z.infer<typeof transactionEnrichmentSchema>
	): Promise<{ stored: StoredSuggestions }> {
		const suggestions: SuggestionItem[] = [];
		const existingTagIds = new Set(context.transaction.existing_tag_ids);
		// category/tag name annotations are optional; IDs are validated by the accept/apply path.

		// Categories
		for (const item of aiResult.category_suggestions) {
			const contextLine = context.transaction.lines.find((line) => line.id === item.line_id);
			if (!contextLine) continue;
			const category = this.db.get<{ id: number; name: string }>(
				'SELECT id, name FROM categories WHERE id = ? LIMIT 1',
				[item.category_id]
			);
			if (!category) continue;
			const key = `category:${item.line_id}:${item.category_id}`;
			if (contextLine.category_id !== null) {
				// Never overwrite existing category automatically; keep suggestion for review if different.
				if (contextLine.category_id !== item.category_id) {
					suggestions.push({
						key,
						type: 'category',
						line_id: item.line_id,
						category_id: item.category_id,
						category_name: category.name,
						confidence: item.confidence,
						rationale: item.rationale,
						status: 'pending'
					});
				}
				continue;
			}
			const canAutoApply = item.confidence >= AUTO_APPLY_CONFIDENCE;
			if (canAutoApply) {
				this.db.run(
					`UPDATE transaction_lines SET category_id = ?, updated_at = unixepoch()
					 WHERE id = ? AND transaction_id = ? AND category_id IS NULL`,
					[item.category_id, item.line_id, transaction.id]
				);
			}
			suggestions.push({
				key,
				type: 'category',
				line_id: item.line_id,
				category_id: item.category_id,
				category_name: category.name,
				confidence: item.confidence,
				rationale: item.rationale,
				status: canAutoApply ? 'applied' : 'pending'
			});
		}

		// Tags
		for (const item of aiResult.tag_suggestions) {
			const tag = this.db.get<{ id: number; name: string }>(
				'SELECT id, name FROM tags WHERE id = ? LIMIT 1',
				[item.tag_id]
			);
			if (!tag) continue;
			if (existingTagIds.has(item.tag_id)) continue;
			const canAutoApply = item.confidence >= AUTO_APPLY_CONFIDENCE;
			if (canAutoApply) {
				const existing = this.db.get<{ transaction_id: number }>(
					'SELECT transaction_id FROM transaction_tags WHERE transaction_id = ? AND tag_id = ? LIMIT 1',
					[transaction.id, item.tag_id]
				);
				if (!existing) {
					this.db.run(
						'INSERT INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)',
						[transaction.id, item.tag_id]
					);
				}
				existingTagIds.add(item.tag_id);
			}
			suggestions.push({
				key: `tag:${item.tag_id}`,
				type: 'tag',
				tag_id: item.tag_id,
				tag_name: tag.name,
				confidence: item.confidence,
				rationale: item.rationale,
				status: canAutoApply ? 'applied' : 'pending'
			});
		}

		// New tags (review-only)
		const seenNewTagNames = new Set<string>();
		for (const item of aiResult.new_tag_suggestions) {
			const normalizedName = item.name.trim().toLowerCase();
			if (!normalizedName || seenNewTagNames.has(normalizedName)) continue;
			seenNewTagNames.add(normalizedName);
			const existingTag = this.db.get<{ id: number }>(
				'SELECT id FROM tags WHERE lower(name) = lower(?) LIMIT 1',
				[item.name]
			);
			if (existingTag) continue;
			suggestions.push({
				key: `new_tag:${normalizedName}`,
				type: 'new_tag',
				name: item.name.trim(),
				confidence: item.confidence,
				rationale: item.rationale,
				status: 'pending'
			});
		}

		// Multi-currency: only possible when deterministic same-account/same-day evidence exists.
		if (aiResult.multi_currency_suggestion && context.same_day_rate_evidence) {
			const suggestion = aiResult.multi_currency_suggestion;
			const evidence = context.same_day_rate_evidence;
			const suggestionCurrency = suggestion.receipt_currency.trim().toUpperCase();
			if (
				suggestionCurrency === evidence.receipt_currency &&
				suggestion.exchange_rate_thousandths === evidence.exchange_rate_thousandths
			) {
				const validation = this.multiCurrency.validateAndPrepare(
					transaction,
					transaction.lines,
					{
						receipt_currency: suggestionCurrency,
						exchange_rate_thousandths: suggestion.exchange_rate_thousandths,
						receipt_total_cents: suggestion.receipt_total_cents
					}
				);
				if (validation.valid && validation.prepared) {
					const canAutoApply =
						suggestion.confidence >= MULTI_CURRENCY_AUTO_APPLY_CONFIDENCE;
					if (canAutoApply) {
						this.applyPreparedMultiCurrency(transaction.id, validation.prepared);
					}
					suggestions.push({
						key: 'multi_currency',
						type: 'multi_currency',
						receipt_currency: validation.prepared.receipt_currency,
						exchange_rate_thousandths: validation.prepared.exchange_rate_thousandths,
						receipt_total_cents: validation.prepared.receipt_total_cents,
						estimated: true,
						confidence: suggestion.confidence,
						rationale: suggestion.rationale,
						status: canAutoApply ? 'applied' : 'pending'
					});
				}
			}
		}

		// Fee association: only create suggestions that would add a new link.
		// Standalone fee classifications change nothing on the transaction, so they are not surfaced.
		if (aiResult.fee_suggestion?.is_fee) {
			const fee = aiResult.fee_suggestion;
			const targetId = fee.applies_to_transaction_id;
			if (targetId !== null && context.fee_context) {
				const alreadyLinked = context.fee_context.existing_links.some(
					(link) => link.relationship === 'fee_for' && link.related_transaction_id === targetId
				);
				if (alreadyLinked) {
					// already linked; no suggestion needed
				} else {
					const candidateIds = context.fee_context.nearby_candidates.map(
						(c) => c.transaction_id
					);
					const validation = await this.fees.validateFeeSuggestion({
						feeTransactionId: transaction.id,
						principalTransactionId: targetId,
						candidateIds
					});
					if (validation.valid) {
						const canAutoApply = fee.confidence >= AUTO_APPLY_CONFIDENCE;
						if (canAutoApply) {
							await this.links.create({
								transaction_id: transaction.id,
								related_transaction_id: targetId,
								relationship: 'fee_for',
								source: 'ai'
							});
						}
						suggestions.push({
							key: `fee_link:${targetId}`,
							type: 'fee_link',
							applies_to_transaction_id: targetId,
							confidence: fee.confidence,
							rationale: fee.rationale,
							status: canAutoApply ? 'applied' : 'pending'
						});
					}
				}
			}
		}

		return {
			stored: { version: 1, model: null, suggestions }
		};
	}

	private applyPreparedMultiCurrency(
		transactionId: number,
		prepared: {
			receipt_currency: string;
			exchange_rate_thousandths: number;
			receipt_total_cents: number;
			line_amounts: number[];
		}
	): void {
		this.db.transaction(() => {
			const lines = this.db.all<TransactionLineRow>(
				'SELECT * FROM transaction_lines WHERE transaction_id = ? ORDER BY id ASC',
				[transactionId]
			);
			this.db.run(
				`UPDATE transactions
				 SET receipt_currency = ?, receipt_total_cents = ?, exchange_rate_thousandths = ?,
				     updated_at = unixepoch()
				 WHERE id = ?`,
				[
					prepared.receipt_currency,
					prepared.receipt_total_cents,
					prepared.exchange_rate_thousandths,
					transactionId
				]
			);
			lines.forEach((line, index) => {
				this.db.run(
					'UPDATE transaction_lines SET amount_cents = ?, updated_at = unixepoch() WHERE id = ?',
					[prepared.line_amounts[index], line.id]
				);
			});
		});
	}

	async processNextBatch(limit = 20): Promise<{ processed: number; failed: number; claimed: number }> {
		const claimed = await this.analyses.claimPending(limit);
		if (claimed.length === 0) return { processed: 0, failed: 0, claimed: 0 };

		const transactionIds = claimed.map((analysis) => analysis.transaction_id);
		const contexts = new Map<number, EnrichmentContext>();
		for (const id of transactionIds) {
			const context = await this.buildContext(id);
			if (context) contexts.set(id, context);
		}
		const availableIds = Array.from(contexts.keys());
		if (availableIds.length === 0) {
			for (const analysis of claimed) {
				await this.failAnalysis(analysis, 'Transaction not found');
			}
			return { processed: 0, failed: claimed.length, claimed: claimed.length };
		}

		const batchContext = await this.buildBatchContext(availableIds);
		let batchResult: z.infer<typeof batchEnrichmentSchema>;
		let model: string | null = null;
		try {
			const response = await this.ai.requestStructured({
				systemPrompt: ENRICHMENT_SYSTEM_PROMPT,
				userContent: JSON.stringify(batchContext),
				tool: ENRICHMENT_TOOL,
				schema: batchEnrichmentSchema,
				capability: 'tools',
				temperature: 0.1,
				maxTokens: 250_000,
				timeoutMs: 60_000
			});
			batchResult = response.data;
			model = response.model;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			for (const analysis of claimed) {
				await this.failAnalysis(analysis, message, model);
			}
			return { processed: 0, failed: claimed.length, claimed: claimed.length };
		}

		const resultsById = new Map(batchResult.results.map((result) => [result.transaction_id, result]));
		let processed = 0;
		let failed = 0;
		for (const analysis of claimed) {
			const context = contexts.get(analysis.transaction_id);
			if (!context) {
				await this.failAnalysis(analysis, 'Transaction not found', model);
				failed++;
				continue;
			}
			const aiResult = resultsById.get(analysis.transaction_id);
			if (!aiResult) {
				await this.failAnalysis(analysis, 'AI response omitted this transaction', model);
				failed++;
				continue;
			}
			try {
				const full = await this.transactions.findById(analysis.transaction_id);
				if (!full) throw new Error('Transaction not found');
				const { stored } = await this.buildSuggestions(full, context, aiResult);
				stored.model = model;
				await this.analyses.markComplete(
					analysis.id,
					JSON.stringify(stored),
					model
				);
				processed++;
			} catch (error) {
				await this.failAnalysis(analysis, error instanceof Error ? error.message : String(error), model);
				failed++;
			}
		}
		return { processed, failed, claimed: claimed.length };
	}

	private async failAnalysis(
		analysis: AiTransactionAnalysis,
		message: string,
		model: string | null = analysis.model
	): Promise<void> {
		if (analysis.attempts >= MAX_ATTEMPTS) {
			await this.analyses.markFailed(analysis.id, message, model, null);
		} else {
			const retryAfterSeconds = Math.min(300, 10 * 2 ** Math.max(0, analysis.attempts - 1));
			await this.analyses.markFailed(analysis.id, message, model, retryAfterSeconds);
		}
	}

	async listReviews(): Promise<ReviewAnalysisView[]> {
		const analyses = await this.analyses.findAll({ limit: 200, unapprovedOnly: true });
		const views: ReviewAnalysisView[] = [];
		for (const analysis of analyses) {
			const full = await this.transactions.findById(analysis.transaction_id);
			const suggestions = parseStoredSuggestions(analysis.suggestions_json);
			if (suggestions) {
				// Hide legacy no-op standalone fee classifications from older analyses.
				suggestions.suggestions = suggestions.suggestions.filter(
					(suggestion) =>
						!(suggestion.type === 'fee_link' && suggestion.applies_to_transaction_id === null)
				);
				for (const suggestion of suggestions.suggestions) {
					if (
						suggestion.type === 'fee_link' &&
						suggestion.applies_to_transaction_id !== null
					) {
						const target = await this.transactions.findById(
							suggestion.applies_to_transaction_id
						);
						if (target) {
							suggestion.target_transaction = {
								id: target.id,
								date: target.transaction_date.toISOString(),
								account_id: target.account_id,
								counterparty: target.counterparty,
								total_cents: target.total_cents
							};
						}
					}
				}
			}
			views.push({
				id: analysis.id,
				transactionId: analysis.transaction_id,
				status: analysis.status,
				model: analysis.model,
				error: analysis.error,
				approvedAt: analysis.approved_at,
				createdAt: analysis.created_at,
				updatedAt: analysis.updated_at,
				suggestions,
				transaction: full
					? {
							id: full.id,
							date: full.transaction_date.toISOString(),
							account_id: full.account_id,
							counterparty: full.counterparty,
							total_cents: full.total_cents,
							receipt_currency: full.receipt_currency,
							receipt_total_cents: full.receipt_total_cents,
							lines: full.lines,
							tags: full.tags ?? []
						}
					: null
			});
		}
		return views;
	}

	async acceptSuggestions(
		analysisId: number,
		keys: string[],
		applyAll = false
	): Promise<ReviewAnalysisView> {
		const analysis = await this.analyses.findById(analysisId);
		if (!analysis) throw new ReviewError('Analysis not found', 404, 'NOT_FOUND');
		const stored = parseStoredSuggestions(analysis.suggestions_json);
		if (!stored) throw new ReviewError('Analysis has no suggestions', 400, 'NO_SUGGESTIONS');
		const full = await this.transactions.findById(analysis.transaction_id);
		if (!full) throw new ReviewError('Transaction not found', 404, 'TRANSACTION_NOT_FOUND');

		const selectedKeys = applyAll
			? stored.suggestions.filter((item) => item.status === 'pending').map((item) => item.key)
			: keys;
		if (selectedKeys.length === 0) {
			throw new ReviewError('Select at least one suggestion to accept', 400);
		}

		for (const key of selectedKeys) {
			const suggestion = stored.suggestions.find((item) => item.key === key);
			if (!suggestion) throw new ReviewError(`Suggestion not found: ${key}`, 400);
			if (suggestion.status !== 'pending') continue;

			if (suggestion.type === 'category') {
				const line = full.lines.find((l) => l.id === suggestion.line_id);
				const category = this.db.get<{ id: number }>('SELECT id FROM categories WHERE id = ?', [
					suggestion.category_id
				]);
				if (!line || !category) throw new ReviewError('Category or line no longer exists', 400);
				this.db.run(
					'UPDATE transaction_lines SET category_id = ?, updated_at = unixepoch() WHERE id = ? AND transaction_id = ?',
					[suggestion.category_id, suggestion.line_id, full.id]
				);
			} else if (suggestion.type === 'tag') {
				const tag = this.db.get<{ id: number }>('SELECT id FROM tags WHERE id = ?', [
					suggestion.tag_id
				]);
				if (!tag) throw new ReviewError('Tag no longer exists', 400);
				const existing = this.db.get<{ transaction_id: number }>(
					'SELECT transaction_id FROM transaction_tags WHERE transaction_id = ? AND tag_id = ? LIMIT 1',
					[full.id, suggestion.tag_id]
				);
				if (!existing) {
					this.db.run('INSERT INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)', [
						full.id,
						suggestion.tag_id
					]);
				}
			} else if (suggestion.type === 'new_tag') {
				let tag = this.db.get<{ id: number }>(
					'SELECT id FROM tags WHERE lower(name) = lower(?) LIMIT 1',
					[suggestion.name]
				);
				if (!tag) {
					tag = this.db.get<{ id: number }>(
						'INSERT INTO tags (name, color) VALUES (?, NULL) RETURNING id',
						[suggestion.name]
					);
				}
				if (tag) {
					const existing = this.db.get<{ transaction_id: number }>(
						'SELECT transaction_id FROM transaction_tags WHERE transaction_id = ? AND tag_id = ? LIMIT 1',
						[full.id, tag.id]
					);
					if (!existing) {
						this.db.run('INSERT INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)', [
							full.id,
							tag.id
						]);
					}
				}
			} else if (suggestion.type === 'multi_currency') {
				const evidence = await this.rates.getSameDayRateEvidence(
					full.account_id,
					full.transaction_date,
					{
						foreignCurrency: suggestion.receipt_currency,
						excludeTransactionId: full.id
					}
				);
				if (
					!evidence ||
					evidence.exchange_rate_thousandths !== suggestion.exchange_rate_thousandths
				) {
					throw new ReviewError('Same-day exchange-rate evidence is no longer available', 400);
				}
				const validation = this.multiCurrency.validateAndPrepare(full, full.lines, {
					receipt_currency: suggestion.receipt_currency,
					exchange_rate_thousandths: suggestion.exchange_rate_thousandths,
					receipt_total_cents: suggestion.receipt_total_cents
				});
				if (!validation.valid || !validation.prepared) {
					throw new ReviewError(validation.errors.join('; '), 400);
				}
				this.applyPreparedMultiCurrency(full.id, validation.prepared);
			} else if (suggestion.type === 'fee_link') {
				if (suggestion.applies_to_transaction_id !== null) {
					const feeContext = await this.fees.getFeeContext(full.id);
					const candidateIds = feeContext?.nearby_candidates.map((c) => c.transaction_id) ?? [];
					const validation = await this.fees.validateFeeSuggestion({
						feeTransactionId: full.id,
						principalTransactionId: suggestion.applies_to_transaction_id,
						candidateIds
					});
					if (!validation.valid) {
						throw new ReviewError(validation.error || 'Invalid fee link', 400);
					}
					await this.links.create({
						transaction_id: full.id,
						related_transaction_id: suggestion.applies_to_transaction_id,
						relationship: 'fee_for',
						source: 'ai'
					});
				}
				// Standalone fee confirmation changes no transaction fields or links.
			}
			suggestion.status = 'applied';
		}

		await this.analyses.updateSuggestions(analysisId, JSON.stringify(stored));
		const refreshed = await this.analyses.findById(analysisId);
		return (await this.listReviews()).find((item) => item.id === refreshed!.id)!;
	}

	async approveReview(id: number): Promise<{ id: number; approvedAt: Date | null }> {
		const analysis = await this.analyses.findById(id);
		if (!analysis) throw new ReviewError('Analysis not found', 404, 'NOT_FOUND');
		const stored = parseStoredSuggestions(analysis.suggestions_json);
		if (stored) {
			let changed = false;
			for (const suggestion of stored.suggestions) {
				if (suggestion.status === 'pending') {
					suggestion.status = 'rejected';
					changed = true;
				}
			}
			if (changed) {
				await this.analyses.updateSuggestions(id, JSON.stringify(stored));
			}
		}
		const approved = await this.analyses.approve(id);
		return { id: approved!.id, approvedAt: approved!.approved_at };
	}

	async approveAllReviews(): Promise<{ approved: number }> {
		const analyses = await this.analyses.findAll({ unapprovedOnly: true, limit: 100000 });
		for (const analysis of analyses) {
			const stored = parseStoredSuggestions(analysis.suggestions_json);
			if (!stored) continue;
			let changed = false;
			for (const suggestion of stored.suggestions) {
				if (suggestion.status === 'pending') {
					suggestion.status = 'rejected';
					changed = true;
				}
			}
			if (changed) {
				await this.analyses.updateSuggestions(analysis.id, JSON.stringify(stored));
			}
		}
		const approved = await this.analyses.approveAll();
		return { approved };
	}

	async rejectSuggestions(
		analysisId: number,
		keys: string[],
		rejectAll = false
	): Promise<ReviewAnalysisView> {
		const analysis = await this.analyses.findById(analysisId);
		if (!analysis) throw new ReviewError('Analysis not found', 404, 'NOT_FOUND');
		const stored = parseStoredSuggestions(analysis.suggestions_json);
		if (!stored) throw new ReviewError('Analysis has no suggestions', 400, 'NO_SUGGESTIONS');
		const selectedKeys = rejectAll
			? stored.suggestions.filter((item) => item.status === 'pending').map((item) => item.key)
			: keys;
		if (selectedKeys.length === 0) {
			throw new ReviewError('Select at least one suggestion to reject', 400);
		}
		for (const key of selectedKeys) {
			const suggestion = stored.suggestions.find((item) => item.key === key);
			if (!suggestion) throw new ReviewError(`Suggestion not found: ${key}`, 400);
			if (suggestion.status === 'pending') suggestion.status = 'rejected';
		}
		await this.analyses.updateSuggestions(analysisId, JSON.stringify(stored));
		const refreshed = await this.analyses.findById(analysisId);
		return (await this.listReviews()).find((item) => item.id === refreshed!.id)!;
	}

	async getQueueStatus() {
		return this.analyses.countByStatus();
	}
}

const ENRICHMENT_SYSTEM_PROMPT = `You are an accounting assistant for a personal ledger. Analyze imported transactions using ONLY the deterministic context and allowed lists provided.
Rules:
- Suggest categories only for the provided line_ids and only from the allowed category IDs. If a line already has a category, do not suggest overwriting it.
- Suggest tags only from allowed tag IDs. New tag names are allowed only as review-only suggestions.
- Be conservative: omit suggestions when historical patterns are weak or ambiguous.
- Fee handling: if a transaction is a fee (e.g. Wise fee, FX fee, ATM fee, service fee), examine the nearby_candidates from fee_context (same or cross-account nearby transfers). Decide whether the fee applies to one of those candidate transaction IDs or is standalone (null). Only use candidate IDs from fee_context; never invent IDs. If the fee is standalone (no matching related transaction), set applies_to_transaction_id to null; standalone fees do not create any transaction change or suggestion. Fee rows should still receive normal category/tag suggestions when appropriate.
- Multi-currency: set multi_currency_suggestion ONLY if same_day_rate_evidence is non-null for that transaction. Use exactly the evidence receipt_currency and exchange_rate_thousandths. If evidence is null, set multi_currency_suggestion to null. Never infer a rate from other days.
- Every transaction in the input must appear in results exactly once.
- Return your result by calling submit_transaction_enrichment.`;

// In-process singleton worker trigger (durable DB queue survives restarts).
let workerRunning = false;
let workerRerun = false;

export function kickEnrichmentWorker(db: Database, options: { aiService?: AiService } = {}): void {
	if (workerRunning) {
		workerRerun = true;
		return;
	}
	workerRunning = true;
	void (async () => {
		try {
			do {
				workerRerun = false;
				const service = new EnrichmentService(db, options);
				// Process available batches until queue drains or an error occurs.
				for (let i = 0; i < 20; i++) {
					const result = await service.processNextBatch(20);
					if (result.claimed === 0) break;
				}
			} while (workerRerun);
		} catch (error) {
			console.error('AI enrichment worker error:', error);
		} finally {
			workerRunning = false;
		}
	})();
}
