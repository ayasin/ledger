import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { Database } from '$lib/server/db';
import { AiService, type ToolDefinition } from '$lib/server/services/ai';
import type { ExtractedReceipt } from '$lib/server/services/receipt-matching';

const currencySchema = z
	.string()
	.trim()
	.length(3)
	.transform((value) => value.toUpperCase());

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

export const RECEIPT_EXTRACTION_TOOL: ToolDefinition = {
	type: 'function',
	function: {
		name: 'submit_receipt_extraction',
		description: 'Submit the structured fields extracted from a receipt image.',
		parameters: {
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
		}
	}
};

const SYSTEM_PROMPT = `You extract structured data from receipt images for a personal accounting app.
Use only what is visible on the receipt. Do not invent missing fields: use null when unknown.
Read the merchant name, transaction date (YYYY-MM-DD), final total, currency, line items, tax, tip, reference, and payment card last 4 digits if present.
Money values must be integer minor units (e.g. $12.34 -> 1234). Confidence must reflect extraction certainty.
Return your result by calling the submit_receipt_extraction tool.`;

export class ReceiptExtractionService {
	constructor(
		db: Database,
		private aiService: AiService = new AiService(db)
	) {}

	async extractFromImage(
		filePath: string,
		mimeType: string
	): Promise<{ extracted: ExtractedReceipt; model: string }> {
		const bytes = await readFile(filePath);
		const dataUrl = `data:${mimeType};base64,${bytes.toString('base64')}`;
		const result = await this.aiService.requestStructured({
			systemPrompt: SYSTEM_PROMPT,
			userContent: [
				{
					type: 'text',
					text: 'Extract the receipt fields using the provided tool.'
				},
				{
					type: 'image_url',
					image_url: { url: dataUrl }
				}
			],
			tool: RECEIPT_EXTRACTION_TOOL,
			schema: extractedReceiptSchema,
			capability: 'vision',
			temperature: 0.1,
			maxTokens: 2000,
			timeoutMs: 60_000
		});
		return { extracted: result.data as ExtractedReceipt, model: result.model };
	}
}
