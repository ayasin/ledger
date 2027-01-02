import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	RECEIPT_EXTRACTION_TOOL,
	ReceiptExtractionError,
	ReceiptExtractionService,
	extractedReceiptSchema,
	extractedReceiptsSchema
} from '../../src/lib/server/services/receipt-extraction';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { createTestPdf } from '../helpers/pdf';

const extracted = {
	merchant: 'Corner Store',
	date: '2025-01-15',
	total_cents: 1234,
	currency: 'USD',
	line_items: [{ description: 'Snacks', amount_cents: 1234 }],
	tip_cents: null,
	tax_cents: 100,
	payment_last4: '4242',
	reference: null,
	confidence: 0.9
};

describe('ReceiptExtractionService', () => {
	let testDb: TestDatabase;
	let tempDir: string;

	beforeEach(() => {
		testDb = createTestDb();
		tempDir = mkdtempSync(join(tmpdir(), 'ledger-receipt-extract-'));
	});

	afterEach(() => {
		testDb.close();
		rmSync(tempDir, { recursive: true, force: true });
	});

	it('sends a single image to the vision model and returns all extracted receipts', async () => {
		const filePath = join(tempDir, 'receipt.png');
		writeFileSync(filePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]));
		const aiService = {
			requestStructured: vi.fn().mockResolvedValue({
				data: { receipts: [extracted] },
				model: 'vision-model'
			})
		};
		const service = new ReceiptExtractionService(testDb.db, aiService as any);
		const result = await service.extractFromFile(filePath, 'image/png');
		expect(result.model).toBe('vision-model');
		expect(result.receipts).toHaveLength(1);
		expect(result.receipts[0].merchant).toBe('Corner Store');

		const options = aiService.requestStructured.mock.calls[0][0];
		expect(options.tool).toEqual(RECEIPT_EXTRACTION_TOOL);
		expect(options.capability).toBe('vision');
		expect(options.maxTokens).toBe(250_000);
		expect(options.reasoningEffort).toBe('none');
		expect(options.schema).toBe(extractedReceiptsSchema);
		expect(options.userContent[1].image_url.url).toMatch(/^data:image\/png;base64,/);
		expect(JSON.stringify(options.systemPrompt)).toContain('multiple separate receipts');
	});

	it('converts PDF pages to images and asks for every receipt in a batch', async () => {
		const filePath = join(tempDir, 'bundle.pdf');
		writeFileSync(filePath, createTestPdf(['Receipt One', 'Receipt Two']));
		const secondReceipt = { ...extracted, merchant: 'Second Merchant', total_cents: 500 };
		const aiService = {
			requestStructured: vi.fn().mockResolvedValue({
				data: { receipts: [extracted, secondReceipt] },
				model: 'vision-model'
			})
		};
		const service = new ReceiptExtractionService(testDb.db, aiService as any);
		const result = await service.extractFromFile(filePath, 'application/pdf');
		expect(result.receipts).toHaveLength(2);
		const options = aiService.requestStructured.mock.calls[0][0];
		expect(options.userContent).toHaveLength(3); // prompt + 2 pages
		expect(options.userContent[0].text).toContain('2 page(s)');
		expect(options.userContent[1].image_url.url).toMatch(/^data:image\/png;base64,/);
		expect(options.userContent[2].image_url.url).toMatch(/^data:image\/png;base64,/);
	});

	it('rejects unreadable PDFs and PDFs exceeding the page limit', async () => {
		const badPath = join(tempDir, 'bad.pdf');
		writeFileSync(badPath, 'not a pdf');
		const aiService = { requestStructured: vi.fn() };
		const service = new ReceiptExtractionService(testDb.db, aiService as any);
		await expect(service.extractFromFile(badPath, 'application/pdf')).rejects.toThrow(
			ReceiptExtractionError
		);

		const manyPages = join(tempDir, 'many.pdf');
		writeFileSync(manyPages, createTestPdf(Array.from({ length: 11 }, (_, i) => `Page ${i}`)));
		await expect(service.extractFromFile(manyPages, 'application/pdf')).rejects.toThrow(
			'must be 10 pages or fewer'
		);
		expect(aiService.requestStructured).not.toHaveBeenCalled();
	});

	it('validates extracted receipt and receipt-batch schema fields', () => {
		const valid = extractedReceiptSchema.parse({
			merchant: ' Store ',
			date: '2025-01-15',
			total_cents: 100,
			currency: 'mxn',
			line_items: [{ description: 'Item', amount_cents: 100 }],
			tip_cents: null,
			tax_cents: 0,
			payment_last4: '1234',
			reference: null,
			confidence: 0.5
		});
		expect(valid.merchant).toBe('Store');
		expect(valid.currency).toBe('MXN');
		expect(
			extractedReceiptSchema.safeParse({
				...valid,
				date: '01/15/2025'
			}).success
		).toBe(false);
		expect(extractedReceiptSchema.safeParse({ ...valid, currency: 'US' }).success).toBe(false);
		expect(extractedReceiptSchema.safeParse({ ...valid, payment_last4: '12' }).success).toBe(false);
		expect(extractedReceiptSchema.safeParse({ ...valid, confidence: 2 }).success).toBe(false);

		expect(extractedReceiptsSchema.parse({ receipts: [valid, valid] }).receipts).toHaveLength(2);
		expect(extractedReceiptsSchema.safeParse({ receipts: [] }).success).toBe(false);
		expect(
			extractedReceiptsSchema.safeParse({ receipts: Array.from({ length: 26 }, () => valid) })
				.success
		).toBe(false);
	});
});
