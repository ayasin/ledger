import type { Database } from '$lib/server/db';
import type { Account as AccountType } from '$lib/server/db/schema';
import {
	normalizeMerchantText,
	type ExtractedReceipt
} from '$lib/server/services/receipt-matching';
import type { ParsedImportRow } from '$lib/server/services/import-parsing';

const DAY_MS = 86_400_000;
const DATE_WINDOW_DAYS = 10;
const MAX_MATCHES = 10;
const MIN_COUNTERPARTY_SIMILARITY = 0.34;

const COUNTERPARTY_STOPWORDS = new Set([
	'inc',
	'llc',
	'ltd',
	'corp',
	'co',
	'company',
	'the',
	'and',
	'payment',
	'purchase',
	'pos',
	'debit',
	'card',
	'online'
]);

interface PendingReceiptItemRow {
	item_id: number;
	item_index: number;
	extracted_json: string | null;
	receipt_id: number;
	filename: string;
	mime_type: string;
}

export interface ImportLikelyReceiptMatch {
	receipt_id: number;
	receipt_filename: string;
	receipt_mime_type: string;
	item_id: number;
	item_index: number;
	extracted: ExtractedReceipt;
	score: number;
	confidence: 'high' | 'medium' | 'low';
	reasons: string[];
	mismatches: string[];
}

function parseExtracted(value: string | null): ExtractedReceipt | null {
	if (!value) return null;
	try {
		const parsed = JSON.parse(value) as Partial<ExtractedReceipt> | null;
		if (!parsed || typeof parsed !== 'object') return null;
		return {
			merchant: typeof parsed.merchant === 'string' ? parsed.merchant : null,
			date: typeof parsed.date === 'string' ? parsed.date : null,
			total_cents: typeof parsed.total_cents === 'number' ? parsed.total_cents : null,
			currency: typeof parsed.currency === 'string' ? parsed.currency : null,
			line_items: Array.isArray(parsed.line_items) ? parsed.line_items : [],
			tip_cents: typeof parsed.tip_cents === 'number' ? parsed.tip_cents : null,
			tax_cents: typeof parsed.tax_cents === 'number' ? parsed.tax_cents : null,
			payment_last4: typeof parsed.payment_last4 === 'string' ? parsed.payment_last4 : null,
			reference: typeof parsed.reference === 'string' ? parsed.reference : null,
			confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 0
		};
	} catch {
		return null;
	}
}

function parseReceiptDate(date: string | null): Date | null {
	if (!date) return null;
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
	if (!match) return null;
	const dateValue = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
	return Number.isNaN(dateValue.getTime()) ? null : dateValue;
}

function meaningfulTokens(value: string | null | undefined): string[] {
	return normalizeMerchantText(value).filter((token) => !COUNTERPARTY_STOPWORDS.has(token));
}

function levenshteinDistance(a: string, b: string): number {
	if (a === b) return 0;
	if (!a.length) return b.length;
	if (!b.length) return a.length;
	let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
	for (let i = 1; i <= a.length; i++) {
		const current = [i];
		for (let j = 1; j <= b.length; j++) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
		}
		previous = current;
	}
	return previous[b.length];
}

function stringSimilarity(a: string, b: string): number {
	const longest = Math.max(a.length, b.length);
	if (longest === 0) return 0;
	return 1 - levenshteinDistance(a, b) / longest;
}

/**
 * Fuzzy counterparty comparison tolerant of noisy statement descriptors
 * (e.g. "Uber *Trip 1234" vs "Uber"). Combines token overlap with a
 * normalized string similarity fallback so near-spellings still match.
 */
export function counterpartySimilarity(
	incoming: string | null | undefined,
	existing: string | null | undefined
): number {
	const incomingTokens = meaningfulTokens(incoming);
	const existingTokens = meaningfulTokens(existing);
	if (incomingTokens.length === 0 || existingTokens.length === 0) return 0;

	const incomingSet = new Set(incomingTokens);
	const existingSet = new Set(existingTokens);
	let shared = 0;
	for (const token of incomingSet) {
		if (existingSet.has(token)) shared++;
	}
	const tokenScore = shared / Math.min(incomingSet.size, existingSet.size);
	const incomingNormalized = incomingTokens.join(' ');
	const existingNormalized = existingTokens.join(' ');
	if (incomingNormalized === existingNormalized) return 1;
	const containment =
		incomingNormalized.includes(existingNormalized) ||
		existingNormalized.includes(incomingNormalized);
	const editScore = stringSimilarity(incomingNormalized, existingNormalized);
	const combined = Math.max(tokenScore, containment ? 0.85 : 0, editScore);
	return Math.min(1, combined);
}

function formatAmount(cents: number): string {
	return `$${(Math.abs(cents) / 100).toFixed(2)}`;
}

export class ImportMatchService {
	constructor(private db: Database) {}

	private getPendingReceiptItems(): PendingReceiptItemRow[] {
		return this.db.all<PendingReceiptItemRow>(
			`SELECT ri.id AS item_id, ri.item_index, ri.extracted_json,
				r.id AS receipt_id, r.filename, r.mime_type
			 FROM receipt_items ri
			 INNER JOIN receipts r ON r.id = ri.receipt_id
			 WHERE ri.status = 'pending'
			   AND ri.extracted_json IS NOT NULL
			   AND r.status IN ('analyzed', 'uploaded')
			 ORDER BY ri.id ASC
			 LIMIT 500`
		);
	}

	async findLikelyMatches(
		parsed: ParsedImportRow,
		targetAccount: AccountType
	): Promise<ImportLikelyReceiptMatch[]> {
		if (!parsed.counterparty || !parsed.counterparty.trim()) return [];

		const targetCurrency = targetAccount.currency.trim().toUpperCase();
		const incomingDate = new Date(parsed.transaction_date);
		const incomingDateUtc = new Date(
			Date.UTC(incomingDate.getUTCFullYear(), incomingDate.getUTCMonth(), incomingDate.getUTCDate())
		);
		const incomingCurrency = parsed.receipt_currency?.trim().toUpperCase() || null;
		const incomingAmounts = [
			Math.abs(parsed.amount_cents),
			...(incomingCurrency === targetCurrency && parsed.receipt_total_cents !== null
				? [Math.abs(parsed.receipt_total_cents)]
				: [])
		];

		const matches: ImportLikelyReceiptMatch[] = [];
		for (const row of this.getPendingReceiptItems()) {
			const extracted = parseExtracted(row.extracted_json);
			if (!extracted) continue;

			const receiptDate = parseReceiptDate(extracted.date);
			if (!receiptDate) continue;
			const dateDiffDays = Math.round(
				Math.abs(receiptDate.getTime() - incomingDateUtc.getTime()) / DAY_MS
			);
			if (dateDiffDays > DATE_WINDOW_DAYS) continue;

			const similarity = counterpartySimilarity(parsed.counterparty, extracted.merchant);
			if (similarity < MIN_COUNTERPARTY_SIMILARITY) continue;

			const receiptCurrency = extracted.currency?.trim().toUpperCase() || null;
			const sameCurrency = receiptCurrency !== null && receiptCurrency === targetCurrency;
			const reasons: string[] = [];
			const mismatches: string[] = [];
			let amountScore = 0;

			if (sameCurrency) {
				if (extracted.total_cents === null) continue;
				const receiptTotal = Math.abs(extracted.total_cents);
				const tolerance = Math.max(200, Math.round(receiptTotal * 0.02));
				let bestDelta: number | null = null;
				for (const amount of incomingAmounts) {
					const delta = Math.abs(amount - receiptTotal);
					if (bestDelta === null || delta < bestDelta) bestDelta = delta;
				}
				if (bestDelta === null || bestDelta > tolerance) continue;
				if (bestDelta === 0) {
					amountScore = 25;
					reasons.push(`Exact amount match (${formatAmount(receiptTotal)} ${targetCurrency})`);
				} else {
					amountScore = 15;
					reasons.push(
						`Amount within tolerance ($${(bestDelta / 100).toFixed(2)} difference in ${targetCurrency})`
					);
				}
			} else if (receiptCurrency) {
				reasons.push(
					`Currencies differ (account ${targetCurrency}, receipt ${receiptCurrency}); matched on counterparty and date`
				);
			} else {
				reasons.push('Receipt currency unknown; matched on counterparty and date');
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
			} else if (dateDiffDays <= 5) {
				score += 10;
				reasons.push(`Date within ${dateDiffDays} days`);
				mismatches.push(`Date differs by ${dateDiffDays} days`);
			} else {
				score += 5;
				reasons.push(`Date within ${dateDiffDays} days`);
				mismatches.push(`Date differs by ${dateDiffDays} days`);
			}

			score += amountScore;
			const confidence: ImportLikelyReceiptMatch['confidence'] =
				score >= 70 ? 'high' : score >= 45 ? 'medium' : 'low';
			matches.push({
				receipt_id: row.receipt_id,
				receipt_filename: row.filename,
				receipt_mime_type: row.mime_type,
				item_id: row.item_id,
				item_index: row.item_index,
				extracted,
				score,
				confidence,
				reasons,
				mismatches
			});
		}

		matches.sort((a, b) => {
			if (b.score !== a.score) return b.score - a.score;
			return b.item_id - a.item_id;
		});
		return matches.slice(0, MAX_MATCHES);
	}
}
