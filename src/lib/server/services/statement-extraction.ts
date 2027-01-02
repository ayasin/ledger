import { pdf } from 'pdf-to-img';
import { z } from 'zod';
import type { Database } from '$lib/server/db';
import {
	AiService,
	type ChatContentPart,
	type StructuredProgressEvent,
	type ToolDefinition
} from '$lib/server/services/ai';

export const MAX_STATEMENT_SIZE = 10 * 1024 * 1024;
export const MAX_STATEMENT_PDF_PAGES = 15;
export const MAX_STATEMENT_TRANSACTIONS = 1000;
export const STATEMENT_PAGES_PER_CHUNK = 2;

const currencySchema = z
	.string()
	.trim()
	.length(3)
	.transform((value) => value.toUpperCase());

export class StatementExtractionError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'StatementExtractionError';
	}
}

export interface ExtractedStatementTransaction {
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

export const extractedStatementTransactionSchema = z.object({
	transaction_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
	counterparty: z.string().trim().max(255).nullable(),
	amount_cents: z.number().int(),
	receipt_currency: currencySchema.nullable(),
	receipt_total_cents: z.number().int().positive().nullable(),
	reference: z.string().trim().max(255).nullable(),
	memo: z.string().trim().max(1000).nullable(),
	description: z.string().trim().max(1000).nullable(),
	category_name: z.string().trim().max(255).nullable(),
	confidence: z.number().min(0).max(1)
});

export const extractedStatementSchema = z.object({
	transactions: z
		.array(extractedStatementTransactionSchema)
		.max(MAX_STATEMENT_TRANSACTIONS)
});

const statementTransactionJsonSchema = {
	type: 'object',
	additionalProperties: false,
	required: [
		'transaction_date',
		'counterparty',
		'amount_cents',
		'receipt_currency',
		'receipt_total_cents',
		'reference',
		'memo',
		'description',
		'category_name',
		'confidence'
	],
	properties: {
		transaction_date: {
			type: 'string',
			description: 'Transaction date in YYYY-MM-DD format'
		},
		counterparty: {
			type: ['string', 'null'],
			description: 'Merchant, payee, payer, or counterparty name'
		},
		amount_cents: {
			type: 'integer',
			description:
				'Signed charged amount in the account/statement currency, in minor units. Charges/withdrawals/debits are negative; credits/deposits/refunds/payments are positive.'
		},
		receipt_currency: {
			type: ['string', 'null'],
			description:
				'Original/receipt currency code when the statement shows both receipt and charged currencies. Only USD or MXN are currently used; otherwise null.'
		},
		receipt_total_cents: {
			type: ['integer', 'null'],
			description:
				'Positive original/receipt-currency amount in minor units when both receipt and charged currencies are shown; otherwise null.'
		},
		reference: {
			type: ['string', 'null'],
			description: 'Reference, transaction ID, check number, or confirmation number if shown'
		},
		memo: { type: ['string', 'null'] },
		description: {
			type: ['string', 'null'],
			description: 'Additional statement description/line detail'
		},
		category_name: {
			type: ['string', 'null'],
			description: 'Category name only if explicitly shown on the statement'
		},
		confidence: { type: 'number', minimum: 0, maximum: 1 }
	}
};

export const STATEMENT_EXTRACTION_TOOL: ToolDefinition = {
	type: 'function',
	function: {
		name: 'submit_statement_extraction',
		description:
			'REQUIRED final tool call: submit every transaction found in the provided bank or credit card statement PDF pages. Do not reply with prose or JSON in a normal message; always call this tool.',
		parameters: {
			type: 'object',
			additionalProperties: false,
			required: ['transactions'],
			properties: {
				transactions: {
					type: 'array',
					minItems: 0,
					maxItems: MAX_STATEMENT_TRANSACTIONS,
					items: statementTransactionJsonSchema
				}
			}
		}
	}
};

const SYSTEM_PROMPT = `You extract structured transactions from bank and credit card statement PDF pages for a personal accounting app.
Use only what is visible in the provided pages. Do not invent missing fields: use null when unknown or not shown.
Return ONE entry in transactions[] for EACH actual transaction/line item on the statement, in statement order. Do not merge transactions.
Exclude non-transaction summary rows such as opening/closing balances, previous/current balance, totals, subtotals, available credit, and payment due amounts unless they are actual transactions.
Read transaction date (YYYY-MM-DD), counterparty/payee/merchant, signed amount, reference/check/confirmation number, memo, description, and explicit category if shown.
Preserve signs: charges, purchases, withdrawals, debits, and fees are negative; deposits, credits, refunds, and payments are positive.
Money values must be integer minor units (e.g. -$12.34 -> -1234; $1,000.00 -> 100000).
amount_cents must be in the selected account/statement currency.
Dual-currency transactions:
- Some statements provide BOTH the original/receipt currency amount and the charged/settlement currency amount. If both are shown, capture both: set amount_cents to the charged/settlement amount in the selected account/statement currency, and set receipt_currency and receipt_total_cents to the original/receipt currency and its positive amount in minor units.
- The only original/receipt currencies currently used are USD and MXN. Set receipt_currency to either "USD" or "MXN"; never invent any other currency code.
- If the statement only shows one currency amount, or the original/receipt currency is the same as the account/statement currency, leave receipt_currency and receipt_total_cents as null.
- If the statement only shows a foreign amount with no separate charged amount, use that amount in amount_cents only if it is in the account currency; otherwise leave receipt fields null when uncertain.
If a transaction spans multiple lines, combine only that transaction into one entry. Ignore page headers, footers, marketing text, and page numbers.
Continuation pages: statements may split one transaction across a page break (for example, a continuation line showing only an exchange-rate calculation). Include that transaction only on the page where it starts; do not duplicate it when a page only contains continuation detail.
Dual-currency example: if a line shows "1.10, MXN 20.00" for a USD account, set amount_cents = -110 (charged USD cents), receipt_currency = "MXN", and receipt_total_cents = 2000. If only one amount is shown, leave receipt_currency and receipt_total_cents null.
If the provided pages contain no actual transactions, call the tool with an empty transactions array.
Be efficient: do NOT write out a draft, numbered list, or detailed reasoning of the transactions in prose before calling the tool. Keep your analysis brief and call submit_statement_extraction directly with the final transactions array.
Confidence must reflect extraction certainty.
CRITICAL: You MUST respond by calling the submit_statement_extraction tool. Never respond with plain text, markdown, explanations, or raw JSON in a normal message.`;

function emptyToNull(value: string | null | undefined): string | null {
	if (value === null || value === undefined) return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

export function normalizeStatementTransaction(
	transaction: z.infer<typeof extractedStatementTransactionSchema>,
	accountCurrency?: string
): ExtractedStatementTransaction {
	let receiptCurrency = emptyToNull(transaction.receipt_currency)?.toUpperCase() ?? null;
	let receiptTotalCents =
		transaction.receipt_total_cents !== null ? Math.abs(transaction.receipt_total_cents) : null;
	let exchangeRateThousandths: number | null = null;

	if (receiptCurrency && receiptTotalCents !== null && transaction.amount_cents !== 0) {
		const rate = Math.round(
			(receiptTotalCents / Math.abs(transaction.amount_cents)) * 1000
		);
		if (rate > 0) {
			exchangeRateThousandths = rate;
		} else {
			receiptCurrency = null;
			receiptTotalCents = null;
		}
	} else {
		receiptCurrency = null;
		receiptTotalCents = null;
	}

	if (
		receiptCurrency &&
		accountCurrency &&
		receiptCurrency === accountCurrency.trim().toUpperCase()
	) {
		// Same-currency "foreign" amount carries no extra multi-currency info.
		receiptCurrency = null;
		receiptTotalCents = null;
		exchangeRateThousandths = null;
	}

	return {
		transaction_date: transaction.transaction_date,
		counterparty: emptyToNull(transaction.counterparty),
		amount_cents: transaction.amount_cents,
		receipt_currency: receiptCurrency,
		receipt_total_cents: receiptTotalCents,
		exchange_rate_thousandths: exchangeRateThousandths,
		reference: emptyToNull(transaction.reference),
		memo: emptyToNull(transaction.memo),
		description: emptyToNull(transaction.description),
		category_name: emptyToNull(transaction.category_name),
		confidence: transaction.confidence
	};
}

function isPdfBuffer(buffer: Buffer): boolean {
	return buffer.subarray(0, Math.min(buffer.length, 1024)).includes(Buffer.from('%PDF-'));
}

export class StatementExtractionService {
	constructor(
		private db: Database,
		private aiService: AiService = new AiService(db)
	) {}

	async extractFromPdf(
		buffer: Buffer,
		context: { accountName: string; accountCurrency: string },
		options: {
			onStatus?: (message: string) => void;
			onProgress?: (event: StructuredProgressEvent) => void;
		} = {}
	): Promise<{ transactions: ExtractedStatementTransaction[]; model: string }> {
		if (buffer.length === 0) {
			throw new StatementExtractionError('Statement PDF is empty');
		}
		if (buffer.length > MAX_STATEMENT_SIZE) {
			throw new StatementExtractionError('Statement PDF must be 10 MB or smaller');
		}
		if (!isPdfBuffer(buffer)) {
			throw new StatementExtractionError('Statement file must be a valid PDF');
		}

		const accountCurrency = context.accountCurrency.trim().toUpperCase();
		options.onStatus?.('Rendering statement PDF pages...');
		const pageUrls: string[] = [];
		let document: Awaited<ReturnType<typeof pdf>> | null = null;
		try {
			document = await pdf(buffer, { scale: 1.5 });
			if (document.length === 0) {
				throw new StatementExtractionError('Statement PDF has no pages');
			}
			if (document.length > MAX_STATEMENT_PDF_PAGES) {
				throw new StatementExtractionError(
					`Statement PDF must be ${MAX_STATEMENT_PDF_PAGES} pages or fewer`
				);
			}
			for await (const image of document) {
				pageUrls.push(`data:image/png;base64,${image.toString('base64')}`);
			}
			if (pageUrls.length === 0) {
				throw new StatementExtractionError('Statement PDF pages could not be rendered');
			}
		} catch (error) {
			if (error instanceof StatementExtractionError) throw error;
			throw new StatementExtractionError(
				`Could not read statement PDF: ${error instanceof Error ? error.message : String(error)}`
			);
		} finally {
			if (document && !document.isDestroyed) {
				await document.destroy().catch(() => {});
			}
		}

		options.onStatus?.(
			`Rendered ${pageUrls.length} page(s); waiting for the AI model to read the statement...`
		);

		const totalPages = pageUrls.length;
		const chunks: Array<{ start: number; end: number; urls: string[] }> = [];
		for (let startIndex = 0; startIndex < totalPages; startIndex += STATEMENT_PAGES_PER_CHUNK) {
			const urls = pageUrls.slice(startIndex, startIndex + STATEMENT_PAGES_PER_CHUNK);
			chunks.push({
				start: startIndex + 1,
				end: startIndex + urls.length,
				urls
			});
		}

		const transactions: ExtractedStatementTransaction[] = [];
		let model = '';
		for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
			const chunk = chunks[chunkIndex];
			options.onStatus?.(
				`Reading statement pages ${chunk.start}-${chunk.end} of ${totalPages} (batch ${chunkIndex + 1} of ${chunks.length})...`
			);
			const contentParts: ChatContentPart[] = [
				{
					type: 'text',
					text: `Extract every transaction that STARTS on statement pages ${chunk.start}-${chunk.end} (batch ${chunkIndex + 1} of ${chunks.length}; ${totalPages} total page(s)) for ${accountCurrency} account "${context.accountName}". Return one transactions[] entry per actual transaction starting on these pages; do not include balances or summary rows. Ignore continuation lines from transactions that started on earlier pages and do not duplicate them. Include both receipt/original currency and charged currency when both appear. Do not draft a list in prose; call submit_statement_extraction directly.`
				},
				...chunk.urls.map<ChatContentPart>((url) => ({
					type: 'image_url',
					image_url: { url }
				}))
			];

			const result = await this.aiService.requestStructured({
				systemPrompt: SYSTEM_PROMPT,
				userContent: contentParts,
				tool: STATEMENT_EXTRACTION_TOOL,
				schema: extractedStatementSchema,
				capability: 'vision',
				temperature: 0.1,
				maxTokens: 250_000,
				timeoutMs: 300_000,
				reasoningEffort: 'none',
				maxRetries: 2,
				...(options.onProgress ? { onProgress: options.onProgress } : {})
			});
			model = result.model;
			transactions.push(
				...result.data.transactions.map((transaction) =>
					normalizeStatementTransaction(transaction, accountCurrency)
				)
			);
		}

		if (transactions.length === 0) {
			throw new StatementExtractionError('No transactions were found in this statement PDF');
		}
		if (transactions.length > MAX_STATEMENT_TRANSACTIONS) {
			throw new StatementExtractionError(
				`Statement PDF contains too many transactions (max ${MAX_STATEMENT_TRANSACTIONS})`
			);
		}

		return {
			transactions,
			model
		};
	}
}
