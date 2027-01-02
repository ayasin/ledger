import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { POST as checkImport } from '../../src/routes/api/transactions/import/check/+server';
import { ReceiptRepository } from '../../src/lib/server/repositories/receipts';
import { callHandler, readJson } from '../helpers/api';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { seedAccount } from '../helpers/seed';

const extracted = {
	merchant: 'Uber',
	date: '2025-01-15',
	total_cents: 1234,
	currency: 'USD',
	line_items: [{ description: 'Ride', amount_cents: 1234 }],
	tip_cents: null,
	tax_cents: null,
	payment_last4: null,
	reference: null,
	confidence: 0.9
};

describe('POST /api/transactions/import/check', () => {
	let testDb: TestDatabase;
	let accountId: number;
	let receiptId: number;
	let itemId: number;

	beforeEach(async () => {
		testDb = createTestDb();
		accountId = (await seedAccount(testDb.db, { code: '1000', currency: 'USD' })).id!;
		const repo = new ReceiptRepository(testDb.db);
		const receipt = await repo.create({
			filename: 'uber.png',
			file_path: '/tmp/uber.png',
			mime_type: 'image/png',
			file_size: 20,
			status: 'analyzed'
		});
		receiptId = receipt.id;
		const [item] = await repo.createItems(receipt.id, [
			{
				extracted_json: JSON.stringify(extracted),
				matches_json: '[]'
			}
		]);
		itemId = item.id;
	});

	afterEach(() => {
		testDb.close();
	});

	const columnMapping = {
		'0': 'date',
		'1': 'amount',
		'2': 'counterparty'
	};

	it('returns likely receipt matches per valid imported row with summary counts', async () => {
		const response = await callHandler({
			handler: checkImport,
			db: testDb.db,
			method: 'POST',
			body: {
				accountId,
				columnMapping,
				rows: [
					['2025-01-15', '12.34', 'Uber'],
					['2025-01-16', '99.00', 'Somewhere Else'],
					['bad-date', '1', 'Broken']
				]
			}
		});
		expect(response.status).toBe(200);
		const body = await readJson(response);
		expect(body.data.summary).toEqual({
			total_rows: 3,
			valid_rows: 2,
			invalid_rows: 1,
			rows_with_likely_matches: 1,
			rows_without_likely_matches: 1
		});

		const [matchedRow, unmatchedRow, invalidRow] = body.data.rows;
		expect(matchedRow).toMatchObject({
			row_index: 0,
			row_number: 1,
			error: null,
			parsed: {
				transaction_date: '2025-01-15T00:00:00.000Z',
				counterparty: 'Uber',
				amount_cents: 1234,
				currency: 'USD',
				receipt_currency: null,
				receipt_total_cents: null,
				category_name: '',
				tags: [],
				description: null
			}
		});
		expect(matchedRow.likely_matches).toHaveLength(1);
		expect(matchedRow.likely_matches[0]).toMatchObject({
			receipt_id: receiptId,
			receipt_filename: 'uber.png',
			receipt_mime_type: 'image/png',
			item_id: itemId,
			item_index: 0,
			score: 90,
			confidence: 'high',
			extracted: { merchant: 'Uber', total_cents: 1234, currency: 'USD' }
		});
		expect(unmatchedRow).toMatchObject({ error: null, likely_matches: [] });
		expect(invalidRow).toMatchObject({
			row_index: 2,
			row_number: 3,
			parsed: null,
			error: 'Invalid date format: bad-date',
			likely_matches: []
		});
	});

	it('includes optional parsed CSV fields in check output', async () => {
		const response = await callHandler({
			handler: checkImport,
			db: testDb.db,
			method: 'POST',
			body: {
				accountId,
				columnMapping: {
					...columnMapping,
					'3': 'category',
					'4': 'tags',
					'5': 'description',
					'6': 'receipt_amount',
					'7': 'receipt_currency'
				},
				rows: [
					[
						'2025-01-15',
						'12.34',
						'Uber',
						'Travel',
						'work, trip',
						'Ride home',
						'200',
						'MXN'
					]
				]
			}
		});
		expect(response.status).toBe(200);
		const body = await readJson(response);
		expect(body.data.rows[0].parsed).toMatchObject({
			receipt_currency: 'MXN',
			receipt_total_cents: 20000,
			category_name: 'Travel',
			tags: ['work', 'trip'],
			description: 'Ride home'
		});
	});

	it('returns 404 for unknown accounts, 400 for invalid bodies, and 500 on DB failures', async () => {
		const missing = await callHandler({
			handler: checkImport,
			db: testDb.db,
			method: 'POST',
			body: { accountId: 99999, columnMapping, rows: [] }
		});
		expect(missing.status).toBe(404);
		expect((await readJson(missing)).error.message).toBe('Account not found');

		const invalid = await callHandler({
			handler: checkImport,
			db: testDb.db,
			method: 'POST',
			body: { accountId, columnMapping, rows: 'nope' }
		});
		expect(invalid.status).toBe(400);
		expect((await readJson(invalid)).error.message).toBe('Invalid import data');

		const failure = await callHandler({
			handler: checkImport,
			db: null,
			method: 'POST',
			body: { accountId, columnMapping: {}, rows: [] }
		});
		expect(failure.status).toBe(500);
		expect((await readJson(failure)).error.message).toBe(
			'Failed to check imported transactions for matches'
		);
	});
});
