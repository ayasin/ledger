import type { Database } from '$lib/server/db';
import { mapTransaction, type TransactionLineRow, type TransactionRow } from '$lib/server/db/mappers';
import { normalizeMerchantText } from '$lib/server/services/receipt-matching';

const DAY_SECONDS = 86_400;
const FEE_WINDOW_DAYS = 14;
const SMALL_FEE_THRESHOLD_CENTS = 2000; // $20
const MAX_NEARBY_CANDIDATES = 10;

const FEE_KEYWORD_RE =
	/\b(fee|fees|wise|commission|service charge|atm fee|fx fee|foreign exchange|interest charge|transfer fee)\b/i;
const TRANSFER_LIKE_RE = /\b(wise|transfer|remittance|fx|exchange)\b/i;

export interface FeeNearbyCandidate {
	transaction_id: number;
	date: string;
	account_id: number;
	account_name: string;
	account_code: string;
	account_currency: string;
	counterparty: string | null;
	total_cents: number;
	receipt_currency: string | null;
	receipt_total_cents: number | null;
	exchange_rate_thousandths: number | null;
	reference: string | null;
	memo: string | null;
	category_ids: number[];
	tag_ids: number[];
}

export interface FeeAssociationContext {
	transaction_id: number;
	nearby_candidates: FeeNearbyCandidate[];
	existing_links: Array<{ id: number; related_transaction_id: number; relationship: string }>;
}

export interface FeeLinkValidationInput {
	feeTransactionId: number;
	principalTransactionId: number;
	candidateIds: number[];
}

export interface FeeLinkValidationResult {
	valid: boolean;
	error?: string;
}

export class FeeAssociationService {
	constructor(private db: Database) {}

	private getTransactionText(tx: TransactionRow, lines: TransactionLineRow[]): string {
		return [
			tx.counterparty,
			tx.memo,
			tx.reference,
			...lines.map((line) => line.description)
		]
			.filter(Boolean)
			.join(' ');
	}

	private loadTransactionWithLines(
		id: number
	): { tx: TransactionRow; lines: TransactionLineRow[] } | null {
		const tx = this.db.get<TransactionRow>('SELECT * FROM transactions WHERE id = ? LIMIT 1', [id]);
		if (!tx) return null;
		const lines = this.db.all<TransactionLineRow>(
			'SELECT * FROM transaction_lines WHERE transaction_id = ? ORDER BY id ASC',
			[id]
		);
		return { tx, lines };
	}

	isFeeText(text: string): boolean {
		return FEE_KEYWORD_RE.test(text);
	}

	private getNearbyTransactions(tx: TransactionRow): TransactionRow[] {
		const start = Math.floor(tx.transaction_date) - FEE_WINDOW_DAYS * DAY_SECONDS;
		const end = Math.floor(tx.transaction_date) + FEE_WINDOW_DAYS * DAY_SECONDS;
		return this.db.all<TransactionRow>(
			`SELECT * FROM transactions
			 WHERE id != ?
			   AND transaction_date >= ?
			   AND transaction_date <= ?
			 ORDER BY ABS(transaction_date - ?) ASC, id DESC
			 LIMIT 200`,
			[tx.id, start, end, tx.transaction_date]
		);
	}

	private getLinesForTransactions(ids: number[]): Map<number, TransactionLineRow[]> {
		const result = new Map<number, TransactionLineRow[]>();
		if (ids.length === 0) return result;
		const placeholders = ids.map(() => '?').join(', ');
		const rows = this.db.all<TransactionLineRow>(
			`SELECT * FROM transaction_lines WHERE transaction_id IN (${placeholders}) ORDER BY id ASC`,
			ids
		);
		for (const row of rows) {
			const list = result.get(row.transaction_id) ?? [];
			list.push(row);
			result.set(row.transaction_id, list);
		}
		return result;
	}

	private getAccountsMap(): Map<
		number,
		{ name: string; code: string; currency: string }
	> {
		const rows = this.db.all<{ id: number; name: string; code: string; currency: string }>(
			'SELECT id, name, code, currency FROM accounts'
		);
		return new Map(rows.map((row) => [row.id, { name: row.name, code: row.code, currency: row.currency }]));
	}

	private getTagIdsForTransactions(ids: number[]): Map<number, number[]> {
		const result = new Map<number, number[]>();
		if (ids.length === 0) return result;
		const placeholders = ids.map(() => '?').join(', ');
		const rows = this.db.all<{ transaction_id: number; tag_id: number }>(
			`SELECT transaction_id, tag_id FROM transaction_tags WHERE transaction_id IN (${placeholders})`,
			ids
		);
		for (const row of rows) {
			const list = result.get(row.transaction_id) ?? [];
			list.push(row.tag_id);
			result.set(row.transaction_id, list);
		}
		return result;
	}

	/**
	 * Returns nearby context if the transaction looks like a fee candidate, otherwise null.
	 */
	async getFeeContext(transactionId: number): Promise<FeeAssociationContext | null> {
		const loaded = this.loadTransactionWithLines(transactionId);
		if (!loaded) return null;
		const { tx, lines } = loaded;
		const text = this.getTransactionText(tx, lines);
		const keywordMatch = this.isFeeText(text);
		const isSmallAmount =
			Math.abs(tx.total_cents) > 0 && Math.abs(tx.total_cents) <= SMALL_FEE_THRESHOLD_CENTS;

		const nearbyRows = this.getNearbyTransactions(tx);
		if (!keywordMatch && !isSmallAmount) return null;

		const nearbyLines = this.getLinesForTransactions(nearbyRows.map((row) => row.id));
		const nearbyWithText = nearbyRows.map((row) => ({
			row,
			text: this.getTransactionText(row, nearbyLines.get(row.id) ?? [])
		}));

		const transferLikeCandidates = nearbyWithText.filter(
			({ row, text: candidateText }) =>
				row.account_id === tx.account_id || TRANSFER_LIKE_RE.test(candidateText)
		);
		if (!keywordMatch && transferLikeCandidates.length === 0) return null;

		const accounts = this.getAccountsMap();
		const tagMap = this.getTagIdsForTransactions(nearbyRows.map((row) => row.id));
		const feeTokens = normalizeMerchantText(text);
		const feeAbs = Math.max(Math.abs(tx.total_cents), 1);

		const ranked = nearbyWithText
			.filter(({ row, text: candidateText }) =>
				row.account_id === tx.account_id || TRANSFER_LIKE_RE.test(candidateText)
			)
			.map(({ row, text: candidateText }) => {
				let rank = 0;
				const days = Math.abs(row.transaction_date - tx.transaction_date) / DAY_SECONDS;
				rank += Math.max(0, 10 - days);
				if (row.reference && tx.reference && row.reference.toLowerCase() === tx.reference.toLowerCase()) {
					rank += 15;
				}
				const candidateTokens = normalizeMerchantText(candidateText);
				const shared = candidateTokens.filter((token) => feeTokens.includes(token)).length;
				rank += shared * 3;
				const candidateAbs = Math.max(Math.abs(row.total_cents), 1);
				const ratio = feeAbs / candidateAbs;
				if (ratio > 0 && ratio <= 0.2) rank += 4;
				if (row.account_id === tx.account_id) rank += 2;
				return { row, rank, candidateText };
			})
			.sort((a, b) => b.rank - a.rank || Math.abs(a.row.transaction_date - tx.transaction_date) - Math.abs(b.row.transaction_date - tx.transaction_date))
			.slice(0, MAX_NEARBY_CANDIDATES);

		const candidateIds = ranked.map(({ row }) => row.id);
		const candidateLines = this.getLinesForTransactions(candidateIds);
		const candidateTags = this.getTagIdsForTransactions(candidateIds);

		const nearbyCandidates: FeeNearbyCandidate[] = ranked.map(({ row }) => {
			const account = accounts.get(row.account_id);
			const mapped = mapTransaction(row);
			return {
				transaction_id: row.id,
				date: mapped.transaction_date.toISOString(),
				account_id: row.account_id,
				account_name: account?.name ?? '',
				account_code: account?.code ?? '',
				account_currency: account?.currency ?? 'USD',
				counterparty: row.counterparty,
				total_cents: row.total_cents,
				receipt_currency: row.receipt_currency,
				receipt_total_cents: row.receipt_total_cents,
				exchange_rate_thousandths: row.exchange_rate_thousandths,
				reference: row.reference,
				memo: row.memo,
				category_ids: (candidateLines.get(row.id) ?? [])
					.map((line) => line.category_id)
					.filter((id): id is number => typeof id === 'number'),
				tag_ids: candidateTags.get(row.id) ?? []
			};
		});

		const existingLinks = this.db
			.all<{ id: number; related_transaction_id: number; relationship: string }>(
				'SELECT id, related_transaction_id, relationship FROM transaction_links WHERE transaction_id = ?',
				[transactionId]
			);

		return {
			transaction_id: transactionId,
			nearby_candidates: nearbyCandidates,
			existing_links: existingLinks
		};
	}

	async validateFeeSuggestion(input: FeeLinkValidationInput): Promise<FeeLinkValidationResult> {
		const { feeTransactionId, principalTransactionId, candidateIds } = input;
		if (feeTransactionId === principalTransactionId) {
			return { valid: false, error: 'A transaction cannot be linked to itself' };
		}
		if (!candidateIds.includes(principalTransactionId)) {
			return { valid: false, error: 'Target transaction is not in the provided nearby candidate set' };
		}
		const feeExists = this.db.get<{ id: number }>('SELECT id FROM transactions WHERE id = ?', [feeTransactionId]);
		const principalExists = this.db.get<{ id: number }>('SELECT id FROM transactions WHERE id = ?', [
			principalTransactionId
		]);
		if (!feeExists || !principalExists) {
			return { valid: false, error: 'Fee or target transaction does not exist' };
		}

		const existingFeeLinks = this.db.all<{ related_transaction_id: number }>(
			`SELECT related_transaction_id FROM transaction_links
			 WHERE transaction_id = ? AND relationship = 'fee_for'`,
			[feeTransactionId]
		);
		if (
			existingFeeLinks.length > 0 &&
			existingFeeLinks.some((link) => link.related_transaction_id !== principalTransactionId)
		) {
			return { valid: false, error: 'Fee already has a conflicting fee_for link' };
		}

		// Prevent directed link cycles.
		const allLinks = this.db.all<{ transaction_id: number; related_transaction_id: number }>(
			'SELECT transaction_id, related_transaction_id FROM transaction_links'
		);
		const adjacency = new Map<number, number[]>();
		for (const link of allLinks) {
			const list = adjacency.get(link.transaction_id) ?? [];
			list.push(link.related_transaction_id);
			adjacency.set(link.transaction_id, list);
		}
		const stack = [principalTransactionId];
		const seen = new Set<number>();
		while (stack.length > 0) {
			const current = stack.pop()!;
			if (current === feeTransactionId) {
				return { valid: false, error: 'Creating this link would create a cycle' };
			}
			if (seen.has(current)) continue;
			seen.add(current);
			for (const next of adjacency.get(current) ?? []) stack.push(next);
		}

		return { valid: true };
	}
}
