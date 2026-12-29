import { describe, expect, it } from 'vitest';
import { AccountingService } from '../../src/lib/server/services/accounting';

describe('AccountingService', () => {
	const service = new AccountingService();

	describe('validateTransactionTotal', () => {
		it('accepts a single line matching the transaction total', () => {
			expect(
				service.validateTransactionTotal([{ amount_cents: 1234 }], 1234)
			).toEqual({ valid: true });
		});

		it('accepts split lines that sum to the transaction total', () => {
			expect(
				service.validateTransactionTotal(
					[{ amount_cents: 500 }, { amount_cents: 700 }],
					1200
				)
			).toEqual({ valid: true });
		});

		it('rejects transactions with no lines', () => {
			const result = service.validateTransactionTotal([], 0);
			expect(result.valid).toBe(false);
			expect(result.error).toContain('at least 1 line');
		});

		it('rejects mismatched same-currency totals', () => {
			const result = service.validateTransactionTotal([{ amount_cents: 900 }], 1000);
			expect(result).toEqual({
				valid: false,
				error: 'Transaction lines sum ($9.00) does not match total ($10.00)'
			});
		});

		it('accepts multi-currency lines matching the receipt total', () => {
			expect(
				service.validateTransactionTotal(
					[{ amount_cents: 1000 }, { amount_cents: 500 }],
					80,
					1500,
					'MXN',
					53
				)
			).toEqual({ valid: true });
		});

		it('rejects multi-currency lines not matching the receipt total', () => {
			const result = service.validateTransactionTotal(
				[{ amount_cents: 1000 }],
				80,
				1500,
				'MXN',
				53
			);
			expect(result.valid).toBe(false);
			expect(result.error).toContain('10.00 MXN');
			expect(result.error).toContain('15.00 MXN');
		});

		it('falls back to same-currency validation when multi-currency data is incomplete', () => {
			expect(
				service.validateTransactionTotal([{ amount_cents: 1000 }], 1000, 1500, 'MXN', null)
			).toEqual({ valid: true });
		});

		it('treats zero or missing line amounts as zero', () => {
			expect(
				service.validateTransactionTotal(
					[{ amount_cents: 0 }, { amount_cents: 100 }],
					100
				)
			).toEqual({ valid: true });
		});
	});

	describe('calculateExchangeRate', () => {
		it.each([
			[10000, 550, 55],
			[500, 27, 54],
			[3, 1, 333],
			[1000, 1000, 1000]
		])('converts %i original cents / %i usd cents to %i thousandths', (original, usd, expected) => {
			expect(service.calculateExchangeRate(original, usd)).toBe(expected);
		});

		it('throws when original amount is zero', () => {
			expect(() => service.calculateExchangeRate(0, 100)).toThrow(
				'Original amount cannot be zero'
			);
		});
	});

	describe('convertCurrency', () => {
		it.each([
			[10000, 55, 550],
			[1234, 50, 62],
			[0, 55, 0],
			[999, 333, 333]
		])('converts %i cents at %i thousandths to %i', (amount, rate, expected) => {
			expect(service.convertCurrency(amount, rate)).toBe(expected);
		});
	});
});
