import type { Database } from '$lib/server/db';
import type { Account as AccountType } from '$lib/server/db/schema';
import { counterpartySimilarity } from '$lib/server/services/import-matching';

const DAY_MS = 86_400_000;
const DATE_WINDOW_DAYS = 5;
const MAX_MATCHES = 5;
const MIN_COUNTERPARTY_SIMILARITY = 0.34;

interface ExistingTransactionRow {
	id: number;
	transaction_date: number;
	account_id: number;
	counterparty: string | null;
	total_cents: number;
	receipt_currency: string | null;
	receipt_total_cents: number | null;
	reference: string | null;
	memo: string | null;
	status: string;
	account_name: string;
	account_code: string;
	account_currency: string;
}

export interface StatementExistingMatchInput {
	transaction_date: Date;
	amount_cents: number;
	counterparty: string | null;
	reference: string | null;
}

export interface ExistingTransactionMatch {
	transaction: {
		id: number;
		transaction_date: string;
		account_id: number;
		account_name: string;
		account_code: string;
		account_currency: string;
		counterparty: string | null;
		total_cents: number;
		receipt_currency: string | null;
		receipt_total_cents: number | null;
		reference: string | null;
		memo: string | null;
		status: string;
	};
	score: number;
	confidence: 'high' | 'medium' | 'low';
	reasons: string[];
	mismatches: string[];
}

function formatAmount(cents: number): string {
	return `$${(Math.abs(cents) / 100).toFixed(2)}`;
}

export class ExistingTransactionMatchService {
	constructor(private db: Database) {}

	async findMatches(
		input: StatementExistingMatchInput,
		targetAccount: AccountType
	): Promise<ExistingTransactionMatch[]> {
		if (!input.counterparty || !input.counterparty.trim()) return [];

		const targetCurrency = targetAccount.currency.trim().toUpperCase();
		const incomingTime = input.transaction_date.getTime();
		const windowStart = Math.floor((incomingTime - DATE_WINDOW_DAYS * DAY_MS) / 1000);
		const windowEnd = Math.floor((incomingTime + DATE_WINDOW_DAYS * DAY_MS) / 1000);

		const rows = this.db.all<ExistingTransactionRow>(
			`SELECT
				t.id, t.transaction_date, t.account_id, t.counterparty, t.total_cents,
				t.receipt_currency, t.receipt_total_cents, t.reference, t.memo, t.status,
				a.name AS account_name, a.code AS account_code, a.currency AS account_currency
			 FROM transactions t
			 INNER JOIN accounts a ON a.id = t.account_id
			 WHERE t.transaction_date >= ? AND t.transaction_date <= ?
			   AND t.status != 'void'
			 ORDER BY t.transaction_date DESC, t.id DESC
			 LIMIT 500`,
			[windowStart, windowEnd]
		);

		const matches: ExistingTransactionMatch[] = [];
		for (const row of rows) {
			const existingDate = new Date(row.transaction_date * 1000);
			const dateDiffDays = Math.round(
				Math.abs(existingDate.getTime() - incomingTime) / DAY_MS
			);
			if (dateDiffDays > DATE_WINDOW_DAYS) continue;

			const similarity = counterpartySimilarity(
				input.counterparty,
				row.counterparty || row.memo || row.reference || ''
			);
			if (similarity < MIN_COUNTERPARTY_SIMILARITY) continue;

			const existingCurrency = row.account_currency.trim().toUpperCase();
			const sameAccountCurrency = existingCurrency === targetCurrency;
			const reasons: string[] = [];
			const mismatches: string[] = [];
			let amountScore = 0;

			if (sameAccountCurrency) {
				const incomingAmount = Math.abs(input.amount_cents);
				const existingAmounts = [
					Math.abs(row.total_cents),
					...(row.receipt_currency?.trim().toUpperCase() === targetCurrency &&
					row.receipt_total_cents !== null
						? [Math.abs(row.receipt_total_cents)]
						: [])
				];
				const tolerance = Math.max(200, Math.round(incomingAmount * 0.02));
				let bestDelta: number | null = null;
				for (const amount of existingAmounts) {
					const delta = Math.abs(amount - incomingAmount);
					if (bestDelta === null || delta < bestDelta) bestDelta = delta;
				}
				if (bestDelta === null || bestDelta > tolerance) continue;
				if (bestDelta === 0) {
					amountScore = 25;
					reasons.push(
						`Exact amount match (${formatAmount(input.amount_cents)} ${targetCurrency})`
					);
				} else {
					amountScore = 15;
					reasons.push(
						`Amount within tolerance ($${(bestDelta / 100).toFixed(2)} difference in ${targetCurrency})`
					);
				}
			} else {
				reasons.push(
					`Currencies differ (account ${targetCurrency}, existing ${existingCurrency}); matched on counterparty and date`
				);
			}

			let score = Math.round(similarity * 40);
			if (similarity === 1) {
				reasons.push('Counterparty matches exactly');
			} else {
				reasons.push(`Counterparty similarity ${(similarity * 100).toFixed(0)}%`);
			}

			if (dateDiffDays === 0) {
				score += 25;
				reasons.push('Same date');
			} else if (dateDiffDays === 1) {
				score += 20;
				reasons.push('Date within 1 day');
				mismatches.push('Date differs by 1 day');
			} else if (dateDiffDays === 2) {
				score += 16;
				reasons.push('Date within 2 days');
				mismatches.push('Date differs by 2 days');
			} else {
				score += 10;
				reasons.push(`Date within ${dateDiffDays} days`);
				mismatches.push(`Date differs by ${dateDiffDays} days`);
			}

			score += amountScore;
			if (row.account_id === targetAccount.id) {
				score += 5;
				reasons.push('Same account');
			}

			const incomingRef = input.reference?.trim().toLowerCase();
			const existingRef = row.reference?.trim().toLowerCase();
			if (incomingRef && existingRef && (existingRef.includes(incomingRef) || incomingRef.includes(existingRef))) {
				score += 10;
				reasons.push('Reference matches');
			}

			const confidence: ExistingTransactionMatch['confidence'] =
				score >= 70 ? 'high' : score >= 45 ? 'medium' : 'low';
			matches.push({
				transaction: {
					id: row.id,
					transaction_date: existingDate.toISOString(),
					account_id: row.account_id,
					account_name: row.account_name,
					account_code: row.account_code,
					account_currency: row.account_currency,
					counterparty: row.counterparty,
					total_cents: row.total_cents,
					receipt_currency: row.receipt_currency,
					receipt_total_cents: row.receipt_total_cents,
					reference: row.reference,
					memo: row.memo,
					status: row.status
				},
				score,
				confidence,
				reasons,
				mismatches
			});
		}

		matches.sort((a, b) => {
			if (b.score !== a.score) return b.score - a.score;
			return (
				new Date(b.transaction.transaction_date).getTime() -
				new Date(a.transaction.transaction_date).getTime()
			);
		});
		return matches.slice(0, MAX_MATCHES);
	}
}
