import type { Database } from '$lib/server/db';
import { mapTransactionLine, type TransactionLineRow, type TransactionRow } from '$lib/server/db/mappers';
import { normalizeMerchantText } from '$lib/server/services/receipt-matching';

export interface PatternExample {
	transaction_id: number;
	date: string;
	account_id: number;
	counterparty: string | null;
	description: string | null;
	category_ids: number[];
	tag_ids: number[];
}

export interface CategoryPattern {
	category_id: number;
	category_name: string;
	count: number;
	examples: Array<{ transaction_id: number; counterparty: string | null; description: string | null }>;
}

export interface TagPattern {
	tag_id: number;
	tag_name: string;
	count: number;
	examples: Array<{ transaction_id: number; counterparty: string | null }>;
}

export interface PatternContext {
	accountCurrency: string;
	categories: CategoryPattern[];
	tags: TagPattern[];
	similarTransactions: PatternExample[];
}

interface HistoricalTransaction {
	id: number;
	account_id: number;
	transaction_date: Date;
	counterparty: string | null;
	memo: string | null;
	reference: string | null;
	lines: TransactionLineRow[];
	tagIds: number[];
}

function placeholders(count: number): string {
	return Array.from({ length: count }, () => '?').join(', ');
}

export class PatternService {
	constructor(private db: Database) {}

	async getContext(transactionId: number, lookback = 300): Promise<PatternContext> {
		const target = this.db.get<TransactionRow>(
			'SELECT * FROM transactions WHERE id = ? LIMIT 1',
			[transactionId]
		);
		const accountRow = target
			? this.db.get<{ currency: string }>('SELECT currency FROM accounts WHERE id = ? LIMIT 1', [
					target.account_id
				])
			: undefined;
		const accountCurrency = accountRow?.currency || 'USD';
		if (!target) {
			return { accountCurrency, categories: [], tags: [], similarTransactions: [] };
		}

		const targetLines = this.db
			.all<TransactionLineRow>(
				'SELECT * FROM transaction_lines WHERE transaction_id = ? ORDER BY id ASC',
				[transactionId]
			)
			.map(mapTransactionLine);
		const targetTokens = normalizeMerchantText(
			[
				target.counterparty,
				target.memo,
				target.reference,
				...targetLines.map((line) => line.description)
			]
				.filter(Boolean)
				.join(' ')
		);

		if (targetTokens.length === 0) {
			return { accountCurrency, categories: [], tags: [], similarTransactions: [] };
		}

		const historyRows = this.db.all<TransactionRow>(
			`SELECT * FROM transactions WHERE id != ? ORDER BY transaction_date DESC, id DESC LIMIT ?`,
			[transactionId, lookback]
		);
		if (historyRows.length === 0) {
			return { accountCurrency, categories: [], tags: [], similarTransactions: [] };
		}

		const historyIds = historyRows.map((row) => row.id);
		const lineRows = this.db.all<TransactionLineRow>(
			`SELECT * FROM transaction_lines WHERE transaction_id IN (${placeholders(historyIds.length)}) ORDER BY id ASC`,
			historyIds
		);
		const linesByTx = new Map<number, TransactionLineRow[]>();
		for (const row of lineRows) {
			const list = linesByTx.get(row.transaction_id) ?? [];
			list.push(row);
			linesByTx.set(row.transaction_id, list);
		}

		const tagRows = this.db.all<{ transaction_id: number; tag_id: number }>(
			`SELECT transaction_id, tag_id FROM transaction_tags WHERE transaction_id IN (${placeholders(historyIds.length)})`,
			historyIds
		);
		const tagsByTx = new Map<number, number[]>();
		for (const row of tagRows) {
			const list = tagsByTx.get(row.transaction_id) ?? [];
			list.push(row.tag_id);
			tagsByTx.set(row.transaction_id, list);
		}

		const targetTokenSet = new Set(targetTokens);
		const similar: Array<{ score: number; tx: HistoricalTransaction }> = [];
		for (const row of historyRows) {
			const lines = linesByTx.get(row.id) ?? [];
			const tokens = normalizeMerchantText(
				[
					row.counterparty,
					row.memo,
					row.reference,
					...lines.map((line) => line.description)
				]
					.filter(Boolean)
					.join(' ')
			);
			const shared = tokens.filter((token) => targetTokenSet.has(token)).length;
			if (shared === 0) continue;
			const score = shared / Math.max(targetTokens.length, 1);
			similar.push({
				score,
				tx: {
					id: row.id,
					account_id: row.account_id,
					transaction_date: new Date(row.transaction_date * 1000),
					counterparty: row.counterparty,
					memo: row.memo,
					reference: row.reference,
					lines,
					tagIds: tagsByTx.get(row.id) ?? []
				}
			});
		}

		similar.sort((a, b) => {
			if (b.score !== a.score) return b.score - a.score;
			return b.tx.transaction_date.getTime() - a.tx.transaction_date.getTime();
		});
		const topSimilar = similar.slice(0, 15);

		const categoriesMap = new Map<number, { name: string; count: number; examples: Array<{ transaction_id: number; counterparty: string | null; description: string | null }> }>();
		const tagsMap = new Map<number, { name: string; count: number; examples: Array<{ transaction_id: number; counterparty: string | null }> }>();

		const allCategories = this.db.all<{ id: number; name: string }>('SELECT id, name FROM categories');
		const categoryNames = new Map(allCategories.map((c) => [c.id, c.name]));
		const allTags = this.db.all<{ id: number; name: string }>('SELECT id, name FROM tags');
		const tagNames = new Map(allTags.map((t) => [t.id, t.name]));

		for (const { tx } of topSimilar) {
			const seenCategories = new Set<number>();
			for (const line of tx.lines) {
				if (line.category_id === null || line.category_id === undefined) continue;
				if (seenCategories.has(line.category_id)) continue;
				seenCategories.add(line.category_id);
				const entry = categoriesMap.get(line.category_id) ?? {
					name: categoryNames.get(line.category_id) ?? `Category ${line.category_id}`,
					count: 0,
					examples: []
				};
				entry.count++;
				if (entry.examples.length < 3) {
					entry.examples.push({
						transaction_id: tx.id,
						counterparty: tx.counterparty,
						description: line.description
					});
				}
				categoriesMap.set(line.category_id, entry);
			}
			for (const tagId of tx.tagIds) {
				const entry = tagsMap.get(tagId) ?? {
					name: tagNames.get(tagId) ?? `Tag ${tagId}`,
					count: 0,
					examples: []
				};
				entry.count++;
				if (entry.examples.length < 3) {
					entry.examples.push({ transaction_id: tx.id, counterparty: tx.counterparty });
				}
				tagsMap.set(tagId, entry);
			}
		}

		const categories: CategoryPattern[] = Array.from(categoriesMap.entries())
			.map(([category_id, value]) => ({ category_id, category_name: value.name, count: value.count, examples: value.examples }))
			.sort((a, b) => b.count - a.count);

		const tags: TagPattern[] = Array.from(tagsMap.entries())
			.map(([tag_id, value]) => ({ tag_id, tag_name: value.name, count: value.count, examples: value.examples }))
			.sort((a, b) => b.count - a.count);

		return {
			accountCurrency,
			categories,
			tags,
			similarTransactions: topSimilar.map(({ tx }) => ({
				transaction_id: tx.id,
				date: tx.transaction_date.toISOString(),
				account_id: tx.account_id,
				counterparty: tx.counterparty,
				description: tx.lines.map((line) => line.description).filter(Boolean).join(' | ') || null,
				category_ids: tx.lines
					.map((line) => line.category_id)
					.filter((id): id is number => typeof id === 'number'),
				tag_ids: tx.tagIds
			}))
		};
	}
}
