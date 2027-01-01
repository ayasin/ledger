import type { Database, QueryParams } from '$lib/server/db';
import {
	mapTransaction,
	mapTransactionLine,
	type TransactionLineRow,
	type TransactionRow
} from '$lib/server/db/mappers';
import type { Transaction, TransactionLine } from '$lib/server/db/schema';

export interface ExtractedReceiptLineItem {
	description: string;
	amount_cents: number;
}

export interface ExtractedReceipt {
	merchant: string | null;
	date: string | null; // YYYY-MM-DD
	total_cents: number | null;
	currency: string | null;
	line_items: ExtractedReceiptLineItem[];
	tip_cents: number | null;
	tax_cents: number | null;
	payment_last4: string | null;
	reference: string | null;
	confidence: number;
}

export interface ReceiptMatchTransaction extends Transaction {
	account: {
		id: number;
		code: string;
		name: string;
		currency: string;
	};
	lines: TransactionLine[];
	tags: Array<{ id: number; name: string; color: string | null }>;
}

export interface ReceiptMatch {
	transaction: ReceiptMatchTransaction;
	score: number;
	confidence: 'high' | 'medium' | 'low';
	reasons: string[];
	mismatches: string[];
	has_attachment: boolean;
}

const RESERVED_NOT_LAST4_CODES = new Set(['1000', '1001', '1002', '1003']);
const DAY_SECONDS = 86_400;

export function normalizeMerchantText(value: string | null | undefined): string[] {
	if (!value) return [];
	return value
		.toLowerCase()
		.replace(/[^a-z0-9\s]/g, ' ')
		.split(/\s+/)
		.map((token) => token.trim())
		.filter((token) => token.length >= 2)
		.filter((token) => !/^\d{4,}$/.test(token));
}

function tokenSimilarity(a: string[], b: string[]): number {
	if (a.length === 0 || b.length === 0) return 0;
	const aSet = new Set(a);
	const bSet = new Set(b);
	let shared = 0;
	for (const token of aSet) {
		if (bSet.has(token)) shared++;
	}
	return shared / Math.min(aSet.size, bSet.size);
}

function formatCents(cents: number): string {
	return `$${(cents / 100).toFixed(2)}`;
}

function parseReceiptDateSeconds(date: string | null): number | null {
	if (!date) return null;
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
	if (!match) return null;
	const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
	return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

export class ReceiptMatchingService {
	constructor(private db: Database) {}

	private getCandidateRows(receipt: ExtractedReceipt): Array<TransactionRow & {
		account_code: string;
		account_name: string;
		account_currency: string;
	}> {
		const conditions: string[] = [];
		const params: QueryParams = [];

		const dateSeconds = parseReceiptDateSeconds(receipt.date);
		if (dateSeconds !== null) {
			conditions.push('t.transaction_date >= ? AND t.transaction_date <= ?');
			params.push(dateSeconds - 10 * DAY_SECONDS, dateSeconds + 10 * DAY_SECONDS);
		}

		if (receipt.total_cents !== null) {
			const tolerance = Math.max(200, Math.round(Math.abs(receipt.total_cents) * 0.02));
			conditions.push(
				`(ABS(t.total_cents - ?) <= ? OR (t.receipt_total_cents IS NOT NULL AND ABS(t.receipt_total_cents - ?) <= ?))`
			);
			params.push(
				receipt.total_cents,
				tolerance,
				receipt.total_cents,
				tolerance
			);
		}

		const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
		return this.db.all(
			`SELECT t.*, a.code AS account_code, a.name AS account_name, a.currency AS account_currency
			 FROM transactions t
			 INNER JOIN accounts a ON a.id = t.account_id
			 ${where}
			 ORDER BY t.transaction_date DESC, t.id DESC
			 LIMIT 500`,
			params
		);
	}

	private getTransactionDetails(transactionId: number): {
		lines: TransactionLine[];
		tags: Array<{ id: number; name: string; color: string | null }>;
		hasAttachment: boolean;
	} {
		const lines = this.db
			.all<TransactionLineRow>(
				'SELECT * FROM transaction_lines WHERE transaction_id = ? ORDER BY id ASC',
				[transactionId]
			)
			.map(mapTransactionLine);
		const tags = this.db
			.all<{ id: number; name: string; color: string | null }>(
				`SELECT tg.id, tg.name, tg.color
				 FROM transaction_tags tt
				 INNER JOIN tags tg ON tg.id = tt.tag_id
				 WHERE tt.transaction_id = ?`,
				[transactionId]
			);
		const attachmentCount = this.db.get<{ value: number }>(
			'SELECT COUNT(*) AS value FROM attachments WHERE transaction_id = ?',
			[transactionId]
		);
		return { lines, tags, hasAttachment: Number(attachmentCount?.value ?? 0) > 0 };
	}

	async findMatches(receipt: ExtractedReceipt, limit = 10): Promise<ReceiptMatch[]> {
		const rows = this.getCandidateRows(receipt);
		const receiptTokens = normalizeMerchantText(receipt.merchant);
		const receiptDate = parseReceiptDateSeconds(receipt.date);
		const tolerance =
			receipt.total_cents === null
				? null
				: Math.max(200, Math.round(Math.abs(receipt.total_cents) * 0.02));

		const scored = rows.map((row) => {
			const tx = mapTransaction(row);
			const account = {
				id: row.account_id,
				code: row.account_code,
				name: row.account_name,
				currency: row.account_currency
			};

			let score = 0;
			const reasons: string[] = [];
			const mismatches: string[] = [];

			// Amount match
			let amountMatched = false;
			let amountNear = false;
			if (receipt.total_cents !== null && tolerance !== null) {
				const candidates = [
					{ label: 'total', value: tx.total_cents },
					...(tx.receipt_total_cents !== null
						? [{ label: 'receipt total', value: tx.receipt_total_cents }]
						: [])
				];
				for (const candidate of candidates) {
					const delta = Math.abs(candidate.value - receipt.total_cents);
					if (delta === 0) {
						amountMatched = true;
						score += 50;
						reasons.push(`Exact amount match (${formatCents(candidate.value)})`);
						break;
					}
					if (delta <= tolerance) {
						amountNear = true;
					}
				}
				if (!amountMatched && amountNear) {
					score += 30;
					reasons.push('Amount within tolerance');
				}
			}

			// Date proximity
			if (receiptDate !== null) {
				const deltaDays = Math.round(Math.abs(tx.transaction_date.getTime() / 1000 - receiptDate) / DAY_SECONDS);
				if (deltaDays === 0) {
					score += 15;
					reasons.push('Same date');
				} else if (deltaDays <= 2) {
					score += 10;
					reasons.push(`Date within ${deltaDays} day${deltaDays === 1 ? '' : 's'}`);
				} else if (deltaDays <= 5) {
					score += 6;
					reasons.push(`Date within ${deltaDays} days`);
				} else {
					score += 3;
					mismatches.push(`Date differs by ${deltaDays} days`);
				}
			}

			// Merchant similarity
			const txTokens = normalizeMerchantText(
				[tx.counterparty, tx.memo, tx.reference].filter(Boolean).join(' ')
			);
			const similarity = tokenSimilarity(receiptTokens, txTokens);
			if (similarity > 0) {
				score += Math.round(similarity * 20);
				reasons.push(`Merchant similarity ${(similarity * 100).toFixed(0)}%`);
			} else if (receiptTokens.length > 0) {
				mismatches.push('Merchant/counterparty did not match');
			}

			// Currency compatibility
			const receiptCurrency = receipt.currency?.toUpperCase() || null;
			if (receiptCurrency) {
				if (tx.receipt_currency?.toUpperCase() === receiptCurrency) {
					score += 5;
					reasons.push(`Receipt currency matches (${receiptCurrency})`);
				} else if (account.currency.toUpperCase() === receiptCurrency) {
					score += 3;
					reasons.push(`Account currency matches (${receiptCurrency})`);
				} else if (tx.receipt_currency) {
					mismatches.push(
						`Currency differs (receipt ${receiptCurrency}, transaction ${tx.receipt_currency})`
					);
				}
			}

			// Reference bonus
			const receiptRef = receipt.reference?.trim().toLowerCase();
			if (receiptRef && tx.reference && tx.reference.toLowerCase().includes(receiptRef)) {
				score += 10;
				reasons.push('Reference matches');
			}

			// Account code as last-4 signal (excluding reserved chart-of-account codes)
			if (
				receipt.payment_last4 &&
				account.code === receipt.payment_last4 &&
				!RESERVED_NOT_LAST4_CODES.has(account.code)
			) {
				score += 20;
				reasons.push(`Account code matches card last-4 (${receipt.payment_last4})`);
			}

			return {
				tx,
				account,
				score,
				reasons,
				mismatches
			};
		});

		scored.sort((a, b) => {
			if (b.score !== a.score) return b.score - a.score;
			return b.tx.transaction_date.getTime() - a.tx.transaction_date.getTime();
		});

		const top = scored.slice(0, limit).map(({ tx, account, score, reasons, mismatches }) => {
			const details = this.getTransactionDetails(tx.id);
			if (details.hasAttachment) {
				score = Math.max(0, score - 15);
				mismatches.push('Transaction already has an attachment');
			}
			const confidence: ReceiptMatch['confidence'] =
				score >= 70 ? 'high' : score >= 45 ? 'medium' : 'low';
			return {
				transaction: {
					...tx,
					account,
					lines: details.lines,
					tags: details.tags
				},
				score,
				confidence,
				reasons,
				mismatches,
				has_attachment: details.hasAttachment
			};
		});

		return top;
	}
}
