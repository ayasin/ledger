import { readFile } from 'node:fs/promises';
import { pdf } from 'pdf-to-img';
import { z } from 'zod';
import type { Database } from '$lib/server/db';
import { AiService, type ChatContentPart, type ToolDefinition } from '$lib/server/services/ai';
import type { ExtractedReceipt } from '$lib/server/services/receipt-matching';

const currencySchema = z
	.string()
	.trim()
	.length(3)
	.transform((value) => value.toUpperCase());

export class ReceiptExtractionError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ReceiptExtractionError';
	}
}

export const extractedReceiptSchema = z.object({
	merchant: z.string().trim().max(255).nullable(),
	date: z
		.string()
		.regex(/^\d{4}-\d{2}-\d{2}$/)
		.nullable(),
	total_cents: z.number().int().nullable(),
	currency: currencySchema.nullable(),
	line_items: z
		.array(
			z.object({
				description: z.string().trim().max(500),
				amount_cents: z.number().int()
			})
		)
		.max(100),
	tip_cents: z.number().int().nonnegative().nullable(),
	tax_cents: z.number().int().nonnegative().nullable(),
	payment_last4: z
		.string()
		.regex(/^\d{4}$/)
		.nullable(),
	reference: z.string().trim().max(255).nullable(),
	confidence: z.number().min(0).max(1)
});

const receiptFieldsJsonSchema = {
	type: 'object',
	additionalProperties: false,
	required: [
		'merchant',
		'date',
		'total_cents',
		'currency',
		'line_items',
		'tip_cents',
		'tax_cents',
		'payment_last4',
		'reference',
		'confidence'
	],
	properties: {
		merchant: { type: ['string', 'null'], description: 'Merchant or business name' },
		date: {
			type: ['string', 'null'],
			description: 'Transaction/receipt date in YYYY-MM-DD format'
		},
		total_cents: {
			type: ['integer', 'null'],
			description: 'Final receipt total in minor units (e.g. cents), including tax and tip'
		},
		currency: {
			type: ['string', 'null'],
			description: 'ISO 4217 3-letter currency code'
		},
		line_items: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['description', 'amount_cents'],
				properties: {
					description: { type: 'string' },
					amount_cents: { type: 'integer' }
				}
			}
		},
		tip_cents: { type: ['integer', 'null'] },
		tax_cents: { type: ['integer', 'null'] },
		payment_last4: {
			type: ['string', 'null'],
			description: 'Last 4 digits of the payment card/account if shown on the receipt'
		},
		reference: { type: ['string', 'null'] },
		confidence: { type: 'number', minimum: 0, maximum: 1 }
	}
};

export const extractedReceiptsSchema = z.object({
	receipts: z.array(extractedReceiptSchema).min(1).max(25)
});

export const RECEIPT_EXTRACTION_TOOL: ToolDefinition = {
	type: 'function',
	function: {
		name: 'submit_receipt_extraction',
		description:
			'Submit the structured fields for each distinct receipt in the provided receipt image or PDF pages.',
		parameters: {
			type: 'object',
			additionalProperties: false,
			required: ['receipts'],
			properties: {
				receipts: {
					type: 'array',
					minItems: 1,
					maxItems: 25,
					items: receiptFieldsJsonSchema
				}
			}
		}
	}
};

const SYSTEM_PROMPT = `You extract structured data from receipt images and PDF receipt pages for a personal accounting app.
Use only what is visible in the provided content. Do not invent missing fields: use null when unknown.
Read each receipt's merchant name, transaction date (YYYY-MM-DD), final total, currency, line items, tax, tip, reference, and payment card last 4 digits if present.
Money values must be integer minor units (e.g. $12.34 -> 1234). Confidence must reflect extraction certainty.

Multiple receipts in one upload:
- A PDF may be a batch containing multiple separate receipts/transactions (for example Uber trip receipts batched into one PDF). Inspect every page and return ONE entry in the receipts array for EACH distinct receipt/transaction.
- Do not merge multiple receipts into one total, and do not return only the first receipt.
- Each receipt entry must use its own merchant, date, total, currency, line items, reference, and last4. If a receipt spans pages, combine only that receipt's pages into one entry.
- A single image with one receipt should return exactly one entry.

Return your result by calling the submit_receipt_extraction tool with a receipts array.`;

const MAX_PDF_PAGES = 10;

export class ReceiptExtractionService {
	constructor(
		db: Database,
		private aiService: AiService = new AiService(db)
	) {}

	private async buildPdfPageDataUrls(filePath: string): Promise<string[]> {
		try {
			const document = await pdf(filePath, { scale: 1.5 });
			if (document.length === 0) {
				throw new ReceiptExtractionError('PDF receipt has no pages');
			}
			if (document.length > MAX_PDF_PAGES) {
				throw new ReceiptExtractionError(
					`PDF receipt bundle must be ${MAX_PDF_PAGES} pages or fewer`
				);
			}
			const dataUrls: string[] = [];
			for await (const image of document) {
				dataUrls.push(`data:image/png;base64,${image.toString('base64')}`);
			}
			if (dataUrls.length === 0) {
				throw new ReceiptExtractionError('PDF receipt pages could not be rendered');
			}
			return dataUrls;
		} catch (error) {
			if (error instanceof ReceiptExtractionError) throw error;
			throw new ReceiptExtractionError(
				`Could not read PDF receipt: ${error instanceof Error ? error.message : String(error)}`
			);
		}
	}

	async extractFromFile(
		filePath: string,
		mimeType: string
	): Promise<{ receipts: ExtractedReceipt[]; model: string }> {
		const contentParts: ChatContentPart[] = [];
		if (mimeType === 'application/pdf') {
			const pageUrls = await this.buildPdfPageDataUrls(filePath);
			contentParts.push({
				type: 'text',
				text: `Extract all receipt fields from this PDF receipt bundle (${pageUrls.length} page(s)). It may contain multiple separate receipts; return one receipts[] entry per distinct receipt.`
			});
			for (const url of pageUrls) {
				contentParts.push({ type: 'image_url', image_url: { url } });
			}
		} else {
			const bytes = await readFile(filePath);
			contentParts.push({
				type: 'text',
				text: 'Extract the receipt fields using the provided tool.'
			});
			contentParts.push({
				type: 'image_url',
				image_url: { url: `data:${mimeType};base64,${bytes.toString('base64')}` }
			});
		}

		const result = await this.aiService.requestStructured({
			systemPrompt: SYSTEM_PROMPT,
			userContent: contentParts,
			tool: RECEIPT_EXTRACTION_TOOL,
			schema: extractedReceiptsSchema,
			capability: 'vision',
			temperature: 0.1,
			maxTokens: 250_000,
			timeoutMs: 90_000,
			reasoningEffort: 'none'
		});
		return {
			receipts: result.data.receipts as ExtractedReceipt[],
			model: result.model
		};
	}
}
