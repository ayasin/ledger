import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { POST as importTransactions } from '../../src/routes/api/transactions/import/+server';
import { TransactionRepository } from '../../src/lib/server/repositories/transactions';
import { callHandler, readJson } from '../helpers/api';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { seedAccount, seedCategory, seedTag } from '../helpers/seed';

describe('POST /api/transactions/import', () => {
	let testDb: TestDatabase;
	let accountId: number;
	let foodId: number;
	let workId: number;
	let personalId: number;

	beforeEach(async () => {
		testDb = createTestDb();
		accountId = (await seedAccount(testDb.db, { code: '1000', name: 'Cash' })).id!;
		foodId = (await seedCategory(testDb.db, { name: 'Food' })).id!;
		workId = (await seedTag(testDb.db, { name: 'work' })).id!;
		personalId = (await seedTag(testDb.db, { name: 'personal' })).id!;
	});

	afterEach(() => {
		testDb.close();
	});

	const mapping = {
		'0': 'date',
		'1': 'amount',
		'2': 'counterparty',
		'3': 'category',
		'4': 'tags',
		'5': 'memo',
		'6': 'reference',
		'7': 'description',
		'8': 'receipt_amount',
		'9': 'receipt_currency',
		'10': 'exchange_rate'
	};

	it('imports valid rows using supported date, amount, category, tag, and multi-currency formats', async () => {
		const response = await callHandler({
			handler: importTransactions,
			db: testDb.db,
			method: 'POST',
			body: {
				accountId,
				columnMapping: mapping,
				hasHeader: false,
				rows: [
					['2025-01-15', '$12.34', 'Acme', 'Food', 'work, personal', 'Lunch', 'REF-1', 'Lunch description', '', ''],
					['01/20/2025', '1,000.50', 'Beta', 'food', 'WORK, missing-tag', 'Big', 'REF-2', 'Big purchase', '', ''],
					['20-01-2025', '5', '', 'Unknown', '', '', 'REF-3', '', '', ''],
					['2025-02-01', '10', 'Gamma', '', '', '', 'REF-4', 'Foreign', '200', 'MXN', ''],
					['2025-02-02', '25', 'Delta', '', '', '', 'REF-5', 'Same currency', '25', 'USD', ''],
					['bad-date', '10', '', '', '', '', 'REF-6', '', '', ''],
					['2025-02-03', 'not-money', '', '', '', '', 'REF-7', '', '', ''],
					['', '10', '', '', '', '', 'REF-8', '', '', ''],
					['2025-02-04', '', '', '', '', '', 'REF-9', '', '', '']
				]
			}
		});
		expect(response.status).toBe(200);
		const body = await readJson(response);
		expect(body.data).toMatchObject({ success: 5, failed: 4 });
		expect(body.data.errors).toEqual(
			expect.arrayContaining([
				'Row 6: Invalid date format: bad-date',
				'Row 7: Invalid amount: not-money',
				'Row 8: Missing date',
				'Row 9: Missing amount'
			])
		);

		const repo = new TransactionRepository(testDb.db);
		const { items, meta } = await repo.findAll({ limit: 100 });
		expect(meta.total).toBe(5);

		const first = items.find((t) => t.reference === 'REF-1')!;
		expect(first).toMatchObject({
			counterparty: 'Acme',
			total_cents: 1234,
			memo: 'Lunch',
			status: 'posted',
			account_id: accountId
		});
		expect(first.lines[0]).toMatchObject({
			category_id: foodId,
			description: 'Lunch description',
			amount_cents: 1234
		});
		expect(first.transaction_date).toBeInstanceOf(Date);
		expect(first.tags?.map((t) => t.id).sort()).toEqual([workId, personalId].sort());

		const second = items.find((t) => t.reference === 'REF-2')!;
		expect(second.total_cents).toBe(100050);
		expect(second.lines[0].category_id).toBe(foodId);
		expect(second.tags?.map((t) => t.name)).toEqual(['work']);

		const european = items.find((t) => t.reference === 'REF-3')!;
		expect(european.total_cents).toBe(500);
		expect(european.lines[0].category_id).toBeNull();
		expect(european.tags).toEqual([]);

		const foreign = items.find((t) => t.reference === 'REF-4')!;
		expect(foreign).toMatchObject({
			total_cents: 1000,
			receipt_currency: 'MXN',
			receipt_total_cents: 20000,
			exchange_rate_thousandths: 20000
		});
		expect(foreign.lines[0].amount_cents).toBe(20000);

		const sameCurrency = items.find((t) => t.reference === 'REF-5')!;
		expect(sameCurrency.receipt_currency).toBe('');
		expect(sameCurrency.receipt_total_cents).toBeNull();
		expect(sameCurrency.exchange_rate_thousandths).toBeNull();
	});

	it('returns validation errors for malformed import bodies and 500 for invalid JSON', async () => {
		const invalid = await callHandler({
			handler: importTransactions,
			db: testDb.db,
			method: 'POST',
			body: { accountId, rows: 'not-an-array' }
		});
		expect(invalid.status).toBe(400);
		expect((await readJson(invalid)).error.message).toBe('Invalid import data');

		const malformed = await callHandler({
			handler: importTransactions,
			db: testDb.db,
			method: 'POST',
			request: new Request('http://localhost/api/transactions/import', {
				method: 'POST',
				body: '{bad json'
			})
		});
		expect(malformed.status).toBe(500);
		expect((await readJson(malformed)).error.message).toBe('Failed to import transactions');
	});

	it('records per-row database failures without failing the whole import', async () => {
		const response = await callHandler({
			handler: importTransactions,
			db: testDb.db,
			method: 'POST',
			body: {
				accountId: 99999,
				columnMapping: { '0': 'date', '1': 'amount' },
				hasHeader: false,
				rows: [
					['2025-01-15', '10'],
					['2025-01-16', '20']
				]
			}
		});
		expect(response.status).toBe(200);
		const body = await readJson(response);
		expect(body.data.success).toBe(0);
		expect(body.data.failed).toBe(2);
		expect(body.data.errors.every((e: string) => e.startsWith('Row '))).toBe(true);
	});

	it('parses two-digit years and parenthesized negative amounts', async () => {
		const response = await callHandler({
			handler: importTransactions,
			db: testDb.db,
			method: 'POST',
			body: {
				accountId,
				columnMapping: { '0': 'date', '1': 'amount' },
				hasHeader: false,
				rows: [
					['01/20/25', '(12.34)'],
					['20-01-25', '€5']
				]
			}
		});
		expect(response.status).toBe(200);
		const body = await readJson(response);
		expect(body.data).toMatchObject({ success: 2, failed: 0 });

		const { items } = await new TransactionRepository(testDb.db).findAll({ limit: 10 });
		expect(items.map((t) => t.total_cents).sort((a, b) => a - b)).toEqual([-1234, 500]);
		const years = items.map((t) => t.transaction_date.getFullYear());
		expect(years).toEqual([2025, 2025]);
	});

	it('handles header rows by importing them as regular rows when hasHeader is ignored', async () => {
		const response = await callHandler({
			handler: importTransactions,
			db: testDb.db,
			method: 'POST',
			body: {
				accountId,
				columnMapping: { '0': 'date', '1': 'amount' },
				hasHeader: true,
				rows: [
					['Date', 'Amount'],
					['2025-01-15', '10']
				]
			}
		});
		expect(response.status).toBe(200);
		const body = await readJson(response);
		expect(body.data.success).toBe(1);
		expect(body.data.failed).toBe(1);
	});
});
