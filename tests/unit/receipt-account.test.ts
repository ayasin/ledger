import { describe, expect, it } from 'vitest';
import { suggestReceiptAccountId } from '../../src/lib/utils/receiptAccount';

const accounts = [
	{ id: 1, name: 'Cash', code: '1000', currency: 'USD' },
	{ id: 2, name: 'Visa', code: '4242', currency: 'USD' },
	{ id: 3, name: 'Savings', code: '9876', currency: 'USD' },
	{ id: 4, name: 'Mexico Card', code: '5555', currency: 'MXN' }
];

describe('suggestReceiptAccountId', () => {
	it('prefers an account code matching receipt last-4 (excluding reserved codes)', () => {
		expect(
			suggestReceiptAccountId(
				{
					extracted: { payment_last4: '4242', currency: 'USD' },
					matches: [{ score: 99, transaction: { account_id: 3 } }]
				},
				accounts
			)
		).toBe(2);
	});

	it('ignores reserved 1000-1003 codes and falls back to match/currency', () => {
		expect(
			suggestReceiptAccountId(
				{
					extracted: { payment_last4: '1000', currency: 'USD' },
					matches: [{ score: 90, transaction: { account_id: 3 } }]
				},
				accounts
			)
		).toBe(3);
	});

	it('uses the highest-scoring matching transaction account when currency is compatible', () => {
		expect(
			suggestReceiptAccountId(
				{
					extracted: { currency: 'USD' },
					matches: [
						{ score: 20, transaction: { account_id: 3 } },
						{ score: 80, transaction: { account: { id: 1, currency: 'USD' } } }
					]
				},
				accounts
			)
		).toBe(1);

		// Skips a top match account with incompatible currency.
		expect(
			suggestReceiptAccountId(
				{
					extracted: { currency: 'USD' },
					matches: [
						{ score: 99, transaction: { account_id: 4 } },
						{ score: 50, transaction: { account_id: 3 } }
					]
				},
				accounts
			)
		).toBe(3);
	});

	it('falls back to a unique account matching receipt currency', () => {
		expect(
			suggestReceiptAccountId({ extracted: { currency: 'mxn' }, matches: [] }, accounts)
		).toBe(4);
		expect(
			suggestReceiptAccountId(
				{ extracted: { currency: 'EUR' }, matches: [] },
				accounts
			)
		).toBeNull();
		expect(suggestReceiptAccountId({ extracted: null, matches: null }, accounts)).toBeNull();
		expect(
			suggestReceiptAccountId(
				{ extracted: { currency: 'USD' }, matches: [] },
				accounts.filter((account) => account.code !== '4242' && account.code !== '9876')
			)
		).toBe(1);
	});
});
