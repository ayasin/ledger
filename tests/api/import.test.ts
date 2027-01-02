import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as importTransactions } from '../../src/routes/api/transactions/import/+server';
import { TransactionRepository } from '../../src/lib/server/repositories/transactions';
import { callHandler, readJson } from '../helpers/api';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { seedAccount, seedCategory, seedTag, seedTransaction } from '../helpers/seed';
import { ReceiptRepository } from '../../src/lib/server/repositories/receipts';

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
		vi.unstubAllGlobals();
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

	it('queues AI enrichment for imported transactions without blocking import', async () => {
		const { AiSettingsRepository } = await import('../../src/lib/server/repositories/ai-settings');
		const { AiTransactionAnalysisRepository } = await import(
			'../../src/lib/server/repositories/ai-analyses'
		);
		await new AiSettingsRepository(testDb.db).update({
			enabled: true,
			base_url: 'https://ollama.com/v1',
			model: 'deepseek-v4.1-flash:1214'
		});
		vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('provider down')));
		const response = await callHandler({
			handler: importTransactions,
			db: testDb.db,
			method: 'POST',
			body: {
				accountId,
				columnMapping: { '0': 'date', '1': 'amount' },
				hasHeader: false,
				enrichWithAi: true,
				rows: [
					['2025-01-15', '10'],
					['2025-01-16', '20']
				]
			}
		});
		expect(response.status).toBe(200);
		const body = await readJson(response);
		expect(body.data).toMatchObject({ success: 2, failed: 0, queued: 2 });
		expect(body.data.transactionIds).toHaveLength(2);
		const analyses = await new AiTransactionAnalysisRepository(testDb.db).findAll();
		expect(analyses).toHaveLength(2);
		// Let the in-process worker record the provider failure.
		await new Promise((resolve) => setTimeout(resolve, 20));
		const updated = await new AiTransactionAnalysisRepository(testDb.db).findAll();
		expect(updated.every((analysis: any) => analysis.status === 'pending' || analysis.status === 'failed')).toBe(true);
		vi.unstubAllGlobals();
	});

	it('skips AI queueing when disabled by request even if AI is enabled', async () => {
		const { AiSettingsRepository } = await import('../../src/lib/server/repositories/ai-settings');
		await new AiSettingsRepository(testDb.db).update({
			enabled: true,
			base_url: 'https://ollama.com/v1',
			model: 'deepseek-v4.1-flash:1214'
		});
		const response = await callHandler({
			handler: importTransactions,
			db: testDb.db,
			method: 'POST',
			body: {
				accountId,
				columnMapping: { '0': 'date', '1': 'amount' },
				hasHeader: false,
				enrichWithAi: false,
				rows: [['2025-01-15', '10']]
			}
		});
		expect(response.status).toBe(200);
		expect((await readJson(response)).data).toMatchObject({ queued: 0 });
		const { AiTransactionAnalysisRepository } = await import(
			'../../src/lib/server/repositories/ai-analyses'
		);
		expect(await new AiTransactionAnalysisRepository(testDb.db).findAll()).toEqual([]);
	});

	it('still succeeds when AI settings lookup or queue enqueue fails', async () => {
		// Missing ai_settings table exercises the settings lookup failure path.
		testDb.db.exec('DROP TABLE ai_settings');
		const response = await callHandler({
			handler: importTransactions,
			db: testDb.db,
			method: 'POST',
			body: {
				accountId,
				columnMapping: { '0': 'date', '1': 'amount' },
				hasHeader: false,
				rows: [['2025-01-15', '10']]
			}
		});
		expect(response.status).toBe(200);
		expect((await readJson(response)).data).toMatchObject({ success: 1, queued: 0 });

		// Recreate a minimal settings row and force queue insert failure via trigger.
		testDb.db.exec(`
			CREATE TABLE ai_settings (
				id integer PRIMARY KEY NOT NULL CHECK (id = 1),
				enabled integer DEFAULT 0 NOT NULL,
				base_url text DEFAULT 'https://ollama.com/v1' NOT NULL,
				model text DEFAULT '' NOT NULL,
				created_at integer DEFAULT (unixepoch()) NOT NULL,
				updated_at integer DEFAULT (unixepoch()) NOT NULL
			);
			INSERT INTO ai_settings (id, enabled, base_url, model) VALUES (1, 1, 'https://ollama.com/v1', 'm');
			CREATE TRIGGER fail_ai_queue BEFORE INSERT ON ai_transaction_analyses
			BEGIN
				SELECT RAISE(ABORT, 'queue unavailable');
			END;
		`);
		const second = await callHandler({
			handler: importTransactions,
			db: testDb.db,
			method: 'POST',
			body: {
				accountId,
				columnMapping: { '0': 'date', '1': 'amount' },
				hasHeader: false,
				enrichWithAi: true,
				rows: [['2025-01-16', '20']]
			}
		});
		expect(second.status).toBe(200);
		expect((await readJson(second)).data).toMatchObject({ success: 1, queued: 0 });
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

	it('reports likely receipt matches for imported transactions and refreshes receipt match snapshots', async () => {
		const receiptRepo = new ReceiptRepository(testDb.db);
		const receipt = await receiptRepo.create({
			filename: 'uber.png',
			file_path: '/tmp/uber.png',
			mime_type: 'image/png',
			file_size: 20,
			status: 'analyzed'
		});
		const [item] = await receiptRepo.createItems(receipt.id, [
			{
				extracted_json: JSON.stringify({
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
				}),
				matches_json: '[]'
			}
		]);

		const response = await callHandler({
			handler: importTransactions,
			db: testDb.db,
			method: 'POST',
			body: {
				accountId,
				columnMapping: { '0': 'date', '1': 'amount', '2': 'counterparty' },
				hasHeader: false,
				rows: [['2025-01-15', '12.34', 'Uber']]
			}
		});
		expect(response.status).toBe(200);
		const body = await readJson(response);
		expect(body.data).toMatchObject({ success: 1, failed: 0, matchedRows: 1 });
		expect(body.data.likelyMatches).toHaveLength(1);
		const imported = body.data.likelyMatches[0];
		expect(imported).toMatchObject({
			transactionId: body.data.transactionIds[0],
			rowNumber: 1,
			counterparty: 'Uber',
			amountCents: 1234,
			currency: 'USD'
		});
		expect(imported.likelyMatches[0]).toMatchObject({
			receipt_id: receipt.id,
			receipt_filename: 'uber.png',
			item_id: item.id,
			score: 90,
			confidence: 'high'
		});

		const refreshed = await receiptRepo.findItem(receipt.id, item.id);
		const refreshedMatches = JSON.parse(refreshed!.matches_json!);
		expect(refreshedMatches.some((match: any) => match.transaction.id === body.data.transactionIds[0])).toBe(true);
	});

	it('still succeeds when receipt matching fails', async () => {
		testDb.db.exec('DROP TABLE receipt_items');
		const response = await callHandler({
			handler: importTransactions,
			db: testDb.db,
			method: 'POST',
			body: {
				accountId,
				columnMapping: { '0': 'date', '1': 'amount', '2': 'counterparty' },
				hasHeader: false,
				rows: [['2025-01-15', '12.34', 'Uber']]
			}
		});
		expect(response.status).toBe(200);
		const body = await readJson(response);
		expect(body.data).toMatchObject({
			success: 1,
			failed: 0,
			matchedRows: 0,
			likelyMatches: []
		});
	});

	it('auto-categorizes and auto-tags imported rows from historical transactions even without AI', async () => {
		const history = await seedTransaction(testDb.db, accountId, {
			transaction_date: new Date('2025-01-01T00:00:00Z'),
			counterparty: 'Uber',
			total_cents: 900,
			category_id: foodId
		});
		await new TransactionRepository(testDb.db).addTag(history.id!, workId);

		const response = await callHandler({
			handler: importTransactions,
			db: testDb.db,
			method: 'POST',
			body: {
				accountId,
				columnMapping: { '0': 'date', '1': 'amount', '2': 'counterparty' },
				hasHeader: false,
				rows: [['2025-01-15', '12.34', 'Uber Trip']]
			}
		});
		expect(response.status).toBe(200);
		const body = await readJson(response);
		expect(body.data).toMatchObject({ success: 1, failed: 0, queued: 0 });

		const imported = await new TransactionRepository(testDb.db).findById(
			body.data.transactionIds[0]
		);
		expect(imported!.lines[0].category_id).toBe(foodId);
		expect(imported!.tags?.map((tag) => tag.id)).toEqual([workId]);
	});
});
