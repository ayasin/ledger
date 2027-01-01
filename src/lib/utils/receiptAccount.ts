export interface ReceiptAccountCandidate {
	id: number;
	name: string;
	code: string;
	currency: string;
}

export interface ReceiptAccountSuggestionItem {
	extracted?: {
		currency?: string | null;
		payment_last4?: string | null;
	} | null;
	matches?: Array<{
		transaction?: {
			account_id?: number;
			account?: { id?: number; currency?: string } | null;
		} | null;
		score?: number;
	}> | null;
}

const RESERVED_CODES = new Set(['1000', '1001', '1002', '1003']);

/**
 * Deterministically suggests the account for a new transaction created from a receipt.
 * Priority:
 *  1. Account code matching receipt payment last-4 (excluding reserved 1000-1003).
 *  2. Account of the highest-ranked matching transaction.
 *  3. If exactly one active account matches the receipt currency, use it.
 */
export function suggestReceiptAccountId(
	item: ReceiptAccountSuggestionItem,
	accounts: ReceiptAccountCandidate[]
): number | null {
	const receiptCurrency = item.extracted?.currency?.trim().toUpperCase() || null;
	const last4 = item.extracted?.payment_last4?.trim() || null;

	if (last4) {
		const byLast4 = accounts.find(
			(account) => account.code === last4 && !RESERVED_CODES.has(account.code)
		);
		if (byLast4) return byLast4.id;
	}

	const sortedMatches = [...(item.matches ?? [])].sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
	for (const match of sortedMatches) {
		const accountId = match.transaction?.account_id ?? match.transaction?.account?.id;
		if (accountId === undefined) continue;
		const account = accounts.find((candidate) => candidate.id === accountId);
		if (!account) continue;
		if (receiptCurrency && account.currency.toUpperCase() !== receiptCurrency) continue;
		return account.id;
	}

	if (receiptCurrency) {
		const matchingCurrency = accounts.filter(
			(account) => account.currency.toUpperCase() === receiptCurrency
		);
		if (matchingCurrency.length === 1) return matchingCurrency[0].id;
	}

	return null;
}
