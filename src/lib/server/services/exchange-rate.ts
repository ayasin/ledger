import type { Database } from '$lib/server/db';
import type { TransactionRow } from '$lib/server/db/mappers';

export interface SameDayRateEvidence {
	receipt_currency: string;
	exchange_rate_thousandths: number;
	sample_count: number;
	transaction_ids: number[];
}

function dayBoundsSeconds(date: Date | string): { start: number; end: number } {
	const parsed =
		typeof date === 'string'
			? /^\d{4}-\d{2}-\d{2}$/.test(date)
				? new Date(`${date}T00:00:00Z`)
				: new Date(date)
			: date;
	const startMs = Date.UTC(
		parsed.getUTCFullYear(),
		parsed.getUTCMonth(),
		parsed.getUTCDate()
	);
	const start = Math.floor(startMs / 1000);
	return { start, end: start + 86400 };
}

export function computeReceiptTotalCents(totalCents: number, rateThousandths: number): number {
	return Math.round((totalCents * rateThousandths) / 1000);
}

export function computeExchangeRateThousandths(
	receiptTotalCents: number,
	totalCents: number
): number | null {
	if (totalCents === 0) return null;
	return Math.round((receiptTotalCents / totalCents) * 1000);
}

export class ExchangeRateService {
	constructor(private db: Database) {}

	/**
	 * Finds a consistent multi-currency rate from transactions on the same account
	 * and same day. Broader-history inference is intentionally not supported.
	 */
	async getSameDayRateEvidence(
		accountId: number,
		date: Date | string,
		options: { foreignCurrency?: string | null; excludeTransactionId?: number } = {}
	): Promise<SameDayRateEvidence | null> {
		const { start, end } = dayBoundsSeconds(date);
		const params: Array<string | number> = [accountId, start, end];
		let sql = `SELECT * FROM transactions
			WHERE account_id = ?
			  AND transaction_date >= ?
			  AND transaction_date < ?
			  AND receipt_currency IS NOT NULL
			  AND receipt_total_cents IS NOT NULL
			  AND exchange_rate_thousandths IS NOT NULL
			  AND exchange_rate_thousandths > 0
			  AND total_cents != 0`;
		if (options.excludeTransactionId !== undefined) {
			sql += ' AND id != ?';
			params.push(options.excludeTransactionId);
		}
		if (options.foreignCurrency) {
			sql += ' AND UPPER(receipt_currency) = ?';
			params.push(options.foreignCurrency.toUpperCase());
		}
		const rows = this.db.all<TransactionRow>(sql, params);
		if (rows.length === 0) return null;

		const groups = new Map<string, Array<{ id: number; rate: number }>>();
		for (const row of rows) {
			const currency = (row.receipt_currency || '').toUpperCase();
			if (currency.length !== 3) continue;
			const list = groups.get(currency) ?? [];
			list.push({ id: row.id, rate: row.exchange_rate_thousandths! });
			groups.set(currency, list);
		}
		if (groups.size !== 1) return null;

		const [currency, entries] = Array.from(groups.entries())[0];
		const rates = entries.map((entry) => entry.rate).sort((a, b) => a - b);
		const median = rates[Math.floor((rates.length - 1) / 2)];
		const tolerance = Math.max(1, median * 0.01);
		if (rates[0] < median - tolerance || rates[rates.length - 1] > median + tolerance) {
			return null;
		}
		return {
			receipt_currency: currency,
			exchange_rate_thousandths: median,
			sample_count: entries.length,
			transaction_ids: entries.map((entry) => entry.id)
		};
	}
}
