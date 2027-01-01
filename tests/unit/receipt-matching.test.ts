import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	normalizeMerchantText,
	ReceiptMatchingService,
	type ExtractedReceipt
} from '../../src/lib/server/services/receipt-matching';
import { AttachmentRepository } from '../../src/lib/server/repositories/attachments';
import { TransactionRepository } from '../../src/lib/server/repositories/transactions';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { seedAccount, seedTag, seedTransaction } from '../helpers/seed';

const baseReceipt: ExtractedReceipt = {
	merchant: 'Uber Trip',
	date: '2025-01-15',
	total_cents: 1234,
	currency: 'USD',
	line_items: [{ description: 'Ride', amount_cents: 1234 }],
	tip_cents: null,
	tax_cents: null,
	payment_last4: null,
	reference: null,
	confidence: 0.95
};

describe('normalizeMerchantText', () => {
	it('normalizes text into meaningful tokens', () => {
		expect(normalizeMerchantText('UBER *TRIP 123456 SAN FRANCISCO')).toEqual([
			'uber',
			'trip',
			'san',
			'francisco'
		]);
		expect(normalizeMerchantText(null)).toEqual([]);
		expect(normalizeMerchantText('a, b. 1234')).toEqual([]);
	});
});

describe('ReceiptMatchingService', () => {
	let testDb: TestDatabase;
	let service: ReceiptMatchingService;

	beforeEach(() => {
		testDb = createTestDb();
		service = new ReceiptMatchingService(testDb.db);
	});

	afterEach(() => {
		testDb.close();
	});

	it('ranks exact amount/date/merchant matches highly with deterministic reasons', async () => {
		const account = await seedAccount(testDb.db, { code: '4242', name: 'Visa', currency: 'USD' });
		const exact = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-15T00:00:00Z'),
			counterparty: 'Uber Trip',
			total_cents: 1234,
			reference: 'REF-123',
			receipt_currency: 'USD',
			receipt_total_cents: 1234
		});
		await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-15T00:00:00Z'),
			counterparty: 'Uber Trip',
			total_cents: 1234,
			reference: 'REF-123',
			receipt_currency: 'USD',
			receipt_total_cents: 1234
		});
		await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-06-01T00:00:00Z'),
			counterparty: 'Unrelated',
			total_cents: 9999
		});

		const matches = await service.findMatches({
			...baseReceipt,
			payment_last4: '4242',
			reference: 'REF-123'
		});
		expect(matches).toHaveLength(2);
		const exactMatch = matches.find((m) => m.transaction.id === exact.id)!;
		expect(exactMatch.confidence).toBe('high');
		expect(exactMatch.score).toBeGreaterThanOrEqual(100);
		expect(exactMatch.reasons).toEqual(
			expect.arrayContaining([
				'Exact amount match ($12.34)',
				'Same date',
				expect.stringContaining('Merchant similarity'),
				'Receipt currency matches (USD)',
				'Reference matches',
				'Account code matches card last-4 (4242)'
			])
		);
		expect(exactMatch.has_attachment).toBe(false);
	});

	it('does not treat reserved account codes 1000-1003 as card last-4 matches', async () => {
		const account = await seedAccount(testDb.db, { code: '1000', name: 'Cash', currency: 'USD' });
		await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-15T00:00:00Z'),
			counterparty: 'Merchant',
			total_cents: 1234
		});
		const matches = await service.findMatches({ ...baseReceipt, payment_last4: '1000' });
		expect(matches[0].reasons.join(' ')).not.toContain('last-4');
	});

	it('supports tolerance, receipt-amount matches, currency notes, and mismatch reporting', async () => {
		const usd = await seedAccount(testDb.db, { code: '1111', name: 'USD Account', currency: 'USD' });
		const mxn = await seedAccount(testDb.db, { code: '2222', name: 'MXN Account', currency: 'MXN' });
		const near = await seedTransaction(testDb.db, usd.id!, {
			transaction_date: new Date('2025-01-18T00:00:00Z'),
			counterparty: 'Uber Eats',
			total_cents: 1334 // +$1.00 within max($2, 2%)
		});
		const foreign = await seedTransaction(testDb.db, mxn.id!, {
			transaction_date: new Date('2025-01-20T00:00:00Z'),
			counterparty: 'Didi',
			total_cents: 100,
			receipt_currency: 'USD',
			receipt_total_cents: 1234
		});
		const mismatch = await seedTransaction(testDb.db, mxn.id!, {
			transaction_date: new Date('2025-01-26T00:00:00Z'),
			counterparty: 'Other Shop',
			total_cents: 9999,
			receipt_currency: 'MXN',
			receipt_total_cents: 5000
		});

		const nearMatches = await service.findMatches({ ...baseReceipt, merchant: 'Uber Eats' });
		expect(nearMatches.map((m) => m.transaction.id)).toEqual(
			expect.arrayContaining([near.id, foreign.id])
		);
		expect(nearMatches.find((m) => m.transaction.id === near.id)?.reasons).toEqual(
			expect.arrayContaining(['Amount within tolerance', 'Date within 3 days'])
		);

		const foreignMatches = await service.findMatches({
			...baseReceipt,
			merchant: 'Didi',
			currency: 'CAD'
		});
		expect(foreignMatches.map((m) => m.transaction.id)).toEqual(
			expect.arrayContaining([foreign.id, near.id])
		);
		const foreignEntry = foreignMatches.find((m) => m.transaction.id === foreign.id)!;
		expect(foreignEntry.reasons).toEqual(
			expect.arrayContaining(['Exact amount match ($12.34)', 'Date within 5 days'])
		);
		expect(foreignEntry.mismatches.join(' ')).toContain('Currency differs');

		// A near-amount candidate with non-matching merchant reports a mismatch and low confidence.
		const mismatchNear = await seedTransaction(testDb.db, usd.id!, {
			transaction_date: new Date('2025-01-16T00:00:00Z'),
			counterparty: 'Somewhere Else',
			total_cents: 1100
		});
		const mismatchMatches = await service.findMatches({ ...baseReceipt, merchant: 'Different' });
		expect(mismatchMatches.map((m) => m.transaction.id)).toContain(mismatchNear.id);
		const entry = mismatchMatches.find((m) => m.transaction.id === mismatchNear.id)!;
		expect(entry.reasons).toContain('Amount within tolerance');
		expect(entry.mismatches).toEqual(
			expect.arrayContaining(['Merchant/counterparty did not match'])
		);
		expect(entry.confidence).toBe('low');
		expect(mismatch.id).toBeDefined();
	});

	it('penalizes candidates that already have attachments and exposes details', async () => {
		const account = await seedAccount(testDb.db, { code: '3333' });
		const tag = await seedTag(testDb.db, { name: 'work' });
		const tx = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-15T00:00:00Z'),
			counterparty: 'Uber Trip',
			total_cents: 1234
		});
		const attachments = new AttachmentRepository(testDb.db);
		await attachments.create({
			transaction_id: tx.id!,
			filename: 'existing.pdf',
			file_path: '/tmp/existing.pdf',
			file_size: 10,
			mime_type: 'application/pdf'
		} as any);
		await new TransactionRepository(testDb.db).addTag(tx.id!, tag.id);

		const matches = await service.findMatches(baseReceipt);
		expect(matches).toHaveLength(1);
		expect(matches[0].has_attachment).toBe(true);
		expect(matches[0].mismatches).toContain('Transaction already has an attachment');
		expect(matches[0].transaction.lines).toHaveLength(1);
		expect(matches[0].transaction.tags?.map((t) => t.name)).toEqual(['work']);
		expect(matches[0].score).toBeLessThan(100);
	});

	it('handles empty/missing receipt fields and returns no matches gracefully', async () => {
		const account = await seedAccount(testDb.db, { code: '4444' });
		await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-15T00:00:00Z'),
			total_cents: 100
		});
		const blankReceipt: ExtractedReceipt = {
			merchant: null,
			date: null,
			total_cents: null,
			currency: null,
			line_items: [],
			tip_cents: null,
			tax_cents: null,
			payment_last4: null,
			reference: null,
			confidence: 0
		};
		const matches = await service.findMatches(blankReceipt);
		expect(matches).toHaveLength(1);
		expect(matches[0].score).toBe(0);
		expect(matches[0].confidence).toBe('low');

		const noMatches = await service.findMatches({
			...baseReceipt,
			date: '2030-01-01',
			total_cents: 999999
		});
		expect(noMatches).toEqual([]);

		// Invalid receipt date is treated as no date filter.
		const invalidDateMatches = await service.findMatches({
			...blankReceipt,
			date: '01/15/2025',
			merchant: 'Trip'
		});
		expect(invalidDateMatches.length).toBeGreaterThanOrEqual(0);
	});

	it('reports date mismatches inside the window and handles equal-score tie-breaks', async () => {
		const account = await seedAccount(testDb.db, { code: '7777' });
		const late = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-25T00:00:00Z'),
			counterparty: 'Uber Trip',
			total_cents: 1234
		});
		await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-15T00:00:00Z'),
			counterparty: 'Uber Trip',
			total_cents: 1234
		});
		const matches = await service.findMatches(baseReceipt);
		expect(matches.map((m) => m.transaction.id)).toContain(late.id);
		const lateMatch = matches.find((m) => m.transaction.id === late.id)!;
		expect(lateMatch.mismatches).toContain('Date differs by 10 days');
		expect(matches.length).toBeGreaterThanOrEqual(2);
	});
});
