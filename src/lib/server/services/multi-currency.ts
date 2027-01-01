import { computeReceiptTotalCents } from '$lib/server/services/exchange-rate';
import type { Transaction, TransactionLine } from '$lib/server/db/schema';

export interface ProposedMultiCurrency {
	receipt_currency: string;
	exchange_rate_thousandths: number;
	receipt_total_cents?: number | null;
}

export interface MultiCurrencyValidationResult {
	valid: boolean;
	errors: string[];
	prepared?: {
		receipt_currency: string;
		exchange_rate_thousandths: number;
		receipt_total_cents: number;
		line_amounts: number[];
	};
}

export class MultiCurrencyValidationService {
	validateAndPrepare(
		transaction: Pick<Transaction, 'total_cents'>,
		lines: Pick<TransactionLine, 'id' | 'amount_cents'>[],
		suggestion: ProposedMultiCurrency
	): MultiCurrencyValidationResult {
		const errors: string[] = [];
		const currency = suggestion.receipt_currency?.trim().toUpperCase();
		if (!currency || !/^[A-Z]{3}$/.test(currency)) {
			errors.push('Receipt currency must be a 3-letter currency code');
		}
		const rate = suggestion.exchange_rate_thousandths;
		if (!Number.isInteger(rate) || rate <= 0) {
			errors.push('Exchange rate must be a positive integer in thousandths');
		}
		if (!Number.isInteger(transaction.total_cents) || transaction.total_cents <= 0) {
			errors.push('Transaction total must be a positive integer in cents');
		}
		if (lines.length === 0) {
			errors.push('Transaction must have at least one line');
		}
		if (errors.length > 0) return { valid: false, errors };

		const receiptTotal = computeReceiptTotalCents(transaction.total_cents, rate);
		if (receiptTotal <= 0) {
			errors.push('Computed receipt total is not positive');
		}
		if (
			suggestion.receipt_total_cents !== undefined &&
			suggestion.receipt_total_cents !== null &&
			suggestion.receipt_total_cents !== receiptTotal
		) {
			errors.push(
				`Receipt total ${suggestion.receipt_total_cents} does not match total/rate calculation (${receiptTotal})`
			);
		}
		if (errors.length > 0) return { valid: false, errors };

		const baseLineSum = lines.reduce((sum, line) => sum + line.amount_cents, 0);
		if (baseLineSum !== transaction.total_cents) {
			errors.push('Current line amounts do not sum to transaction total');
			return { valid: false, errors };
		}

		// Deterministically rewrite line amounts proportionally so they sum to the foreign total.
		const lineAmounts: number[] = [];
		let allocated = 0;
		for (let i = 0; i < lines.length; i++) {
			if (i === lines.length - 1) {
				lineAmounts.push(receiptTotal - allocated);
			} else {
				const amount = Math.round((lines[i].amount_cents * receiptTotal) / transaction.total_cents);
				lineAmounts.push(amount);
				allocated += amount;
			}
		}
		return {
			valid: true,
			errors: [],
			prepared: {
				receipt_currency: currency,
				exchange_rate_thousandths: rate,
				receipt_total_cents: receiptTotal,
				line_amounts: lineAmounts
			}
		};
	}
}
