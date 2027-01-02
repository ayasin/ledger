import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	counterpartySimilarity,
	ImportMatchService
} from '../../src/lib/server/services/import-matching';
import type { ParsedImportRow } from '../../src/lib/server/services/import-parsing';
import type { ExtractedReceipt } from '../../src/lib/server/services/receipt-matching';
import { ReceiptRepository } from '../../src/lib/server/repositories/receipts';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { seedAccount } from '../helpers/seed';

const baseExtracted: ExtractedReceipt = {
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

function parsedRow(overrides: Partial<ParsedImportRow> = {}): ParsedImportRow {
	return {
		transaction_date: new Date('2025-01-15T00:00:00Z'),
		amount_cents: 1234,
		counterparty: 'Uber',
		receipt_currency: '',
		receipt_total_cents: null,
		exchange_rate_thousandths: null,
		reference: null,
		memo: null,
		category_name: '',
		tags: [],
		description: null,
		...overrides
	};
}

async function seedReceiptItem(
	db: any,
	extracted: ExtractedReceipt | null,
	options: {
		filename?: string;
		itemIndex?: number;
		itemStatus?: 'pending' | 'confirmed';
		receiptStatus?: string;
		rawExtracted?: string | null;
	} = {}
) {
	const repo = new ReceiptRepository(db);
	const receipt = await repo.create({
		filename: options.filename ?? 'receipt.png',
		file_path: `/tmp/${options.filename ?? 'receipt.png'}`,
		mime_type: 'image/png',
		file_size: 10,
		status: (options.receiptStatus ?? 'analyzed') as any
	});
	const items = await repo.createItems(receipt.id, [
		{
			extracted_json:
				options.rawExtracted !== undefined
					? options.rawExtracted
					: extracted
						? JSON.stringify(extracted)
						: null,
			matches_json: '[]',
			status: options.itemStatus ?? 'pending'
		}
	]);
	return { receipt, item: items[0] };
}

describe('counterpartySimilarity', () => {
	it('returns 0 for missing or stopword-only values', () => {
		expect(counterpartySimilarity(null, 'Uber')).toBe(0);
		expect(counterpartySimilarity('Uber', null)).toBe(0);
		expect(counterpartySimilarity('Inc.', 'LLC')).toBe(0);
	});

	it('handles exact, noisy, containment, and near-spelling matches', () => {
		expect(counterpartySimilarity('Uber Trip', 'uber-trip')).toBe(1);
		expect(counterpartySimilarity('UBER *TRIP 123456', 'Uber')).toBeGreaterThanOrEqual(0.85);
		expect(counterpartySimilarity('Starbux Coffee', 'Starbucks Coffee')).toBeGreaterThan(0.7);
		expect(counterpartySimilarity('Completely Different', 'Uber')).toBeLessThan(0.34);
		expect(counterpartySimilarity('!!!!', 'Uber')).toBe(0);
	});
});

describe('ImportMatchService', () => {
	let testDb: TestDatabase;
	let service: ImportMatchService;

	beforeEach(() => {
		testDb = createTestDb();
		service = new ImportMatchService(testDb.db);
	});

	afterEach(() => {
		testDb.close();
	});

	it('matches same-currency receipts on amount, date, and counterparty', async () => {
		const account = await seedAccount(testDb.db, { currency: 'USD' });
		const { receipt, item } = await seedReceiptItem(testDb.db, baseExtracted);
		const matches = await service.findLikelyMatches(
			parsedRow({ amount_cents: -1234 }),
			account
		);
		expect(matches).toHaveLength(1);
		expect(matches[0]).toMatchObject({
			receipt_id: receipt.id,
			receipt_filename: 'receipt.png',
			receipt_mime_type: 'image/png',
			item_id: item.id,
			item_index: 0,
			score: 90,
			confidence: 'high',
			mismatches: []
		});
		expect(matches[0].reasons).toEqual(
			expect.arrayContaining([
				'Exact amount match ($12.34 USD)',
				'Counterparty matches exactly',
				'Same date'
			])
		);
	});

	it('requires amount match within tolerance when account and receipt currencies match', async () => {
		const account = await seedAccount(testDb.db, { currency: 'USD' });
		await seedReceiptItem(testDb.db, baseExtracted);

		const withinTolerance = await service.findLikelyMatches(
			parsedRow({ amount_cents: 1334 }),
			account
		);
		expect(withinTolerance).toHaveLength(1);
		expect(withinTolerance[0].reasons).toContain(
			'Amount within tolerance ($1.00 difference in USD)'
		);
		expect(withinTolerance[0].score).toBe(80);

		const outsideTolerance = await service.findLikelyMatches(
			parsedRow({ amount_cents: 1500 }),
			account
		);
		expect(outsideTolerance).toEqual([]);

		// Falls back to the CSV receipt amount when it is also in the account currency.
		const viaReceiptAmount = await service.findLikelyMatches(
			parsedRow({ amount_cents: 500, receipt_currency: 'USD', receipt_total_cents: 1234 }),
			account
		);
		expect(viaReceiptAmount).toHaveLength(1);
	});

	it('ignores amounts and matches on counterparty and date when receipt currency differs', async () => {
		const account = await seedAccount(testDb.db, { currency: 'USD' });
		const { item } = await seedReceiptItem(testDb.db, {
			...baseExtracted,
			currency: 'MXN',
			total_cents: 20000
		});

		const matches = await service.findLikelyMatches(
			parsedRow({ counterparty: 'Uber *Trip', amount_cents: 1000 }),
			account
		);
		expect(matches).toHaveLength(1);
		expect(matches[0].item_id).toBe(item.id);
		expect(matches[0].reasons).toContain(
			'Currencies differ (account USD, receipt MXN); matched on counterparty and date'
		);
		expect(matches[0].reasons).toContain('Same date');
	});

	it('treats missing receipt currency as unknown and skips same-currency rows without totals', async () => {
		const account = await seedAccount(testDb.db, { currency: 'USD' });
		await seedReceiptItem(testDb.db, { ...baseExtracted, currency: null });
		const unknown = await service.findLikelyMatches(parsedRow(), account);
		expect(unknown).toHaveLength(1);
		expect(unknown[0].reasons).toContain(
			'Receipt currency unknown; matched on counterparty and date'
		);

		testDb.close();
		testDb = createTestDb();
		service = new ImportMatchService(testDb.db);
		const usdAccount = await seedAccount(testDb.db, { currency: 'USD' });
		await seedReceiptItem(testDb.db, { ...baseExtracted, total_cents: null });
		expect(await service.findLikelyMatches(parsedRow(), usdAccount)).toEqual([]);
	});

	it('scores date windows and returns multiple likely matches ranked by score', async () => {
		const account = await seedAccount(testDb.db, { currency: 'USD' });
		const exact = await seedReceiptItem(testDb.db, baseExtracted, { filename: 'exact.png' });
		const second = await seedReceiptItem(
			testDb.db,
			{ ...baseExtracted, date: '2025-01-16', currency: 'MXN', total_cents: 9999 },
			{ filename: 'second.png' }
		);
		await seedReceiptItem(
			testDb.db,
			{ ...baseExtracted, date: '2025-01-17', currency: 'MXN' },
			{ filename: 'within-2.png' }
		);
		await seedReceiptItem(
			testDb.db,
			{ ...baseExtracted, date: '2025-01-20', currency: 'MXN' },
			{ filename: 'within-5.png' }
		);
		await seedReceiptItem(
			testDb.db,
			{ ...baseExtracted, date: '2025-01-23', currency: 'MXN' },
			{ filename: 'within-8.png' }
		);
		await seedReceiptItem(
			testDb.db,
			{ ...baseExtracted, date: '2025-01-26', currency: 'MXN' },
			{ filename: 'outside-window.png' }
		);

		const matches = await service.findLikelyMatches(parsedRow(), account);
		expect(matches).toHaveLength(5);
		expect(matches[0].item_id).toBe(exact.item.id);
		expect(matches[0].score).toBe(90);
		const secondMatch = matches.find((match) => match.item_id === second.item.id)!;
		expect(secondMatch.reasons).toContain('Date within 1 day');
		expect(secondMatch.mismatches).toContain('Date differs by 1 day');
		const twoDay = matches.find((match) => match.receipt_filename === 'within-2.png')!;
		expect(twoDay.reasons).toContain('Date within 2 days');
		expect(twoDay.mismatches).toContain('Date differs by 2 days');
		const fiveDay = matches.find((match) => match.receipt_filename === 'within-5.png')!;
		expect(fiveDay.reasons).toContain('Date within 5 days');
		expect(fiveDay.mismatches).toContain('Date differs by 5 days');
		const eightDay = matches.find((match) => match.receipt_filename === 'within-8.png')!;
		expect(eightDay.reasons).toContain('Date within 8 days');
		expect(eightDay.mismatches).toContain('Date differs by 8 days');
	});

	it('limits results to 10 matches and handles partial matches', async () => {
		const account = await seedAccount(testDb.db, { currency: 'USD' });
		for (let index = 0; index < 12; index++) {
			await seedReceiptItem(
				testDb.db,
				{ ...baseExtracted, currency: 'MXN' },
				{ filename: `r-${index}.png` }
			);
		}
		const matches = await service.findLikelyMatches(parsedRow(), account);
		expect(matches).toHaveLength(10);
		// Equal scores are tie-broken by newest receipt item first.
		expect(matches[0].receipt_filename).toBe('r-11.png');

	});

	it('includes partial counterparty matches with a similarity reason and lower score', async () => {
		const account = await seedAccount(testDb.db, { currency: 'USD' });
		const { item } = await seedReceiptItem(
			testDb.db,
			{ ...baseExtracted, merchant: 'Uber Eats', currency: 'MXN' },
			{ filename: 'partial.png' }
		);
		const matches = await service.findLikelyMatches(
			parsedRow({ counterparty: 'Uber Trip' }),
			account
		);
		expect(matches).toHaveLength(1);
		expect(matches[0].item_id).toBe(item.id);
		expect(matches[0].reasons.join(' ')).toContain('Counterparty similarity');
		expect(matches[0].confidence).toBe('medium');
	});

	it('excludes confirmed, malformed, dateless, and failed receipt items', async () => {
		const account = await seedAccount(testDb.db, { currency: 'USD' });
		await seedReceiptItem(testDb.db, baseExtracted, {
			filename: 'confirmed.png',
			itemStatus: 'confirmed'
		});
		await seedReceiptItem(testDb.db, null, {
			filename: 'malformed.png',
			rawExtracted: 'not-json'
		});
		await seedReceiptItem(testDb.db, null, {
			filename: 'array.png',
			rawExtracted: 'null'
		});
		await seedReceiptItem(testDb.db, { ...baseExtracted, date: '01/15/2025' }, {
			filename: 'bad-date.png'
		});
		await seedReceiptItem(testDb.db, { ...baseExtracted, date: null }, {
			filename: 'no-date.png'
		});
		await seedReceiptItem(testDb.db, baseExtracted, {
			filename: 'failed.png',
			receiptStatus: 'failed'
		});

		expect(await service.findLikelyMatches(parsedRow(), account)).toEqual([]);
		expect(await service.findLikelyMatches(parsedRow({ counterparty: '' }), account)).toEqual([]);
		expect(await service.findLikelyMatches(parsedRow({ counterparty: '   ' }), account)).toEqual([]);
	});

	it('parses partial extraction fields defensively', async () => {
		const account = await seedAccount(testDb.db, { currency: 'USD' });
		await seedReceiptItem(testDb.db, null, {
			rawExtracted: JSON.stringify({
				merchant: 'Uber',
				date: '2025-01-15',
				total_cents: 'not-a-number',
				currency: 'USD',
				line_items: null,
				confidence: 'bad'
			})
		});
		// Same currency but total is invalid -> no amount match.
		expect(await service.findLikelyMatches(parsedRow(), account)).toEqual([]);
	});
});
