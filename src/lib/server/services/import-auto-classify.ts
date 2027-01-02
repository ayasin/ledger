import type { Database } from '$lib/server/db';
import type { ParsedImportRow } from '$lib/server/services/import-parsing';
import { counterpartySimilarity } from '$lib/server/services/import-matching';

const HISTORY_LIMIT = 500;
const MIN_COUNTERPARTY_SIMILARITY = 0.75;
const MIN_CATEGORY_SHARE = 0.6;
const MIN_TAG_SHARE = 0.6;

export interface HistoricalClassificationCandidate {
	id: number;
	counterparty: string | null;
	memo: string | null;
	reference: string | null;
	categoryIds: number[];
	tagIds: number[];
}

export interface ImportClassification {
	categoryId: number | null;
	tagIds: number[];
}

function placeholders(count: number): string {
	return Array.from({ length: count }, () => '?').join(', ');
}

export function loadImportHistory(db: Database): HistoricalClassificationCandidate[] {
	const rows = db.all<{
		id: number;
		counterparty: string | null;
		memo: string | null;
		reference: string | null;
	}>(
		`SELECT id, counterparty, memo, reference
		 FROM transactions
		 WHERE status != 'void'
		 ORDER BY transaction_date DESC, id DESC
		 LIMIT ?`,
		[HISTORY_LIMIT]
	);
	if (rows.length === 0) return [];

	const ids = rows.map((row) => row.id);
	const lineRows = db.all<{ transaction_id: number; category_id: number | null }>(
		`SELECT transaction_id, category_id
		 FROM transaction_lines
		 WHERE transaction_id IN (${placeholders(ids.length)}) AND category_id IS NOT NULL`,
		ids
	);
	const tagRows = db.all<{ transaction_id: number; tag_id: number }>(
		`SELECT transaction_id, tag_id
		 FROM transaction_tags
		 WHERE transaction_id IN (${placeholders(ids.length)})`,
		ids
	);

	const categoriesByTransaction = new Map<number, Set<number>>();
	for (const row of lineRows) {
		if (row.category_id === null) continue;
		const set = categoriesByTransaction.get(row.transaction_id) ?? new Set<number>();
		set.add(row.category_id);
		categoriesByTransaction.set(row.transaction_id, set);
	}
	const tagsByTransaction = new Map<number, Set<number>>();
	for (const row of tagRows) {
		const set = tagsByTransaction.get(row.transaction_id) ?? new Set<number>();
		set.add(row.tag_id);
		tagsByTransaction.set(row.transaction_id, set);
	}

	return rows.map((row) => ({
		id: row.id,
		counterparty: row.counterparty,
		memo: row.memo,
		reference: row.reference,
		categoryIds: Array.from(categoriesByTransaction.get(row.id) ?? []),
		tagIds: Array.from(tagsByTransaction.get(row.id) ?? [])
	}));
}

function classificationText(input: {
	counterparty?: string | null;
	memo?: string | null;
	reference?: string | null;
	description?: string | null;
}): string {
	return (
		input.counterparty ||
		input.memo ||
		input.description ||
		input.reference ||
		''
	).trim();
}

export function classifyImportedTransaction(
	history: HistoricalClassificationCandidate[],
	input: {
		counterparty?: string | null;
		memo?: string | null;
		reference?: string | null;
		description?: string | null;
	}
): ImportClassification {
	const incomingText = classificationText(input);
	if (!incomingText) return { categoryId: null, tagIds: [] };

	const similar = history.filter((candidate) => {
		const existingText =
			candidate.counterparty || candidate.memo || candidate.reference || '';
		return (
			counterpartySimilarity(incomingText, existingText) >= MIN_COUNTERPARTY_SIMILARITY
		);
	});
	if (similar.length === 0) return { categoryId: null, tagIds: [] };

	const categoryCounts = new Map<number, number>();
	const tagCounts = new Map<number, number>();
	for (const candidate of similar) {
		for (const categoryId of candidate.categoryIds) {
			categoryCounts.set(categoryId, (categoryCounts.get(categoryId) ?? 0) + 1);
		}
		for (const tagId of candidate.tagIds) {
			tagCounts.set(tagId, (tagCounts.get(tagId) ?? 0) + 1);
		}
	}

	let categoryId: number | null = null;
	const sortedCategories = Array.from(categoryCounts.entries()).sort((a, b) => b[1] - a[1]);
	if (sortedCategories.length > 0) {
		const [topCategoryId, topCount] = sortedCategories[0];
		const tied = sortedCategories.length > 1 && sortedCategories[1][1] === topCount;
		if (!tied && topCount / similar.length >= MIN_CATEGORY_SHARE) {
			categoryId = topCategoryId;
		}
	}

	const tagIds = Array.from(tagCounts.entries())
		.filter(([, count]) => count / similar.length >= MIN_TAG_SHARE)
		.map(([tagId]) => tagId)
		.sort((a, b) => a - b);

	return { categoryId, tagIds };
}

export function applyImportAutoClassification(
	db: Database,
	transactionId: number,
	parsed: Pick<
		ParsedImportRow,
		'counterparty' | 'memo' | 'reference' | 'description'
	>,
	history: HistoricalClassificationCandidate[]
): { categorized: boolean; tagIds: number[] } {
	const classification = classifyImportedTransaction(history, parsed);
	let categorized = false;
	if (classification.categoryId !== null) {
		const result = db.run(
			`UPDATE transaction_lines
			 SET category_id = ?, updated_at = unixepoch()
			 WHERE transaction_id = ? AND category_id IS NULL`,
			[classification.categoryId, transactionId]
		);
		categorized = result.changes > 0;
	}
	for (const tagId of classification.tagIds) {
		const existing = db.get<{ transaction_id: number }>(
			'SELECT transaction_id FROM transaction_tags WHERE transaction_id = ? AND tag_id = ? LIMIT 1',
			[transactionId, tagId]
		);
		if (!existing) {
			db.run('INSERT INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)', [
				transactionId,
				tagId
			]);
		}
	}
	return { categorized, tagIds: classification.tagIds };
}
