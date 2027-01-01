import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	RECEIPT_EXTRACTION_TOOL,
	ReceiptExtractionService,
	extractedReceiptSchema
} from '../../src/lib/server/services/receipt-extraction';
import { createTestDb, type TestDatabase } from '../helpers/db';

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

	it('sends image content to the vision model and returns extracted data', async () => {
		const filePath = join(tempDir, 'receipt.png');
		writeFileSync(filePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]));
		const aiService = {
			requestStructured: vi.fn().mockResolvedValue({
				data: {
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
				},
				model: 'vision-model'
			})
		};
		const service = new ReceiptExtractionService(testDb.db, aiService as any);
		const result = await service.extractFromImage(filePath, 'image/png');
		expect(result.model).toBe('vision-model');
		expect(result.extracted.merchant).toBe('Corner Store');

		const options = aiService.requestStructured.mock.calls[0][0];
		expect(options.tool).toEqual(RECEIPT_EXTRACTION_TOOL);
		expect(options.capability).toBe('vision');
		expect(options.userContent[1].image_url.url).toMatch(/^data:image\/png;base64,/);
	});

	it('validates extracted receipt schema fields', () => {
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
	});
});
