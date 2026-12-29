import type { Database, QueryParams } from '$lib/server/db';
import {
	mapTransaction,
	mapTransactionLine,
	toNullableUnixSeconds,
	toUnixSeconds,
	type TransactionLineRow,
	type TransactionRow
} from '$lib/server/db/mappers';
import type {
	Account,
	NewTransaction,
	Transaction,
	TransactionLine
} from '$lib/server/db/schema';
import type { TransactionLineInput } from '$lib/server/services/accounting';
import type { ListOptions } from '$lib/types/api';

export interface TransactionFilter extends ListOptions {
	status?: string;
	from_date?: Date;
	to_date?: Date;
	category?: string;
	tag?: string;
	account?: string;
	counterparty?: string;
	line_level_filter?: boolean; // When true, filter lines within transactions
	filter_expr?: string; // JSON-encoded filter expression tree
}

// Filter expression tree node (matches queryParser.ts)
interface FilterNode {
	type: 'filter' | 'group';
	field?: 'category' | 'tag' | 'account' | 'counterparty';
	value?: string;
	negate?: boolean;
	operator?: 'and' | 'or';
	children?: FilterNode[];
}

export interface TransactionWithLines extends Transaction {
	lines: TransactionLine[];
	account?: Account | null;
	tags?: Array<{
		id: number;
		name: string;
		color: string | null;
	}>;
}

interface TagJoinRow {
	tag_id: number;
	tag_name: string;
	tag_color: string | null;
}

function placeholders(count: number): string {
	return Array.from({ length: count }, () => '?').join(', ');
}

export class TransactionRepository {
	constructor(private db: Database) {}

	private emptyResult(page: number, limit: number) {
		return {
			items: [] as TransactionWithLines[],
			meta: { total: 0, page, limit, pages: 0 }
		};
	}

	async findAll(filter: TransactionFilter = {}) {
		const {
			page = 1,
			limit = filter.limit || 50,
			sort = 'transaction_date',
			order = 'desc',
			status,
			from_date,
			to_date,
			category,
			tag,
			account,
			line_level_filter = false,
			filter_expr
		} = filter;
		const offset = (page - 1) * limit;

		// Parse filter expression if provided
		let filterTree: FilterNode | undefined;
		if (filter_expr) {
			try {
				filterTree = JSON.parse(filter_expr);
			} catch (e) {
				console.error('Failed to parse filter_expr:', e);
			}
		}

		const conditions: string[] = [];
		const params: QueryParams = [];
		if (status) {
			conditions.push('status = ?');
			params.push(status);
		}
		if (from_date) {
			conditions.push('transaction_date >= ?');
			params.push(toUnixSeconds(from_date));
		}
		if (to_date) {
			conditions.push('transaction_date <= ?');
			params.push(toUnixSeconds(to_date));
		}

		if (filterTree) {
			const filteredTransactionIds = this.evaluateFilterTree(filterTree);
			if (filteredTransactionIds.length === 0) {
				return this.emptyResult(page, limit);
			}
			conditions.push(`id IN (${placeholders(filteredTransactionIds.length)})`);
			params.push(...filteredTransactionIds);
		} else {
			// Legacy filter logic for backward compatibility
			if (account) {
				const matchingAccounts = this.db.all<{ id: number }>(
					'SELECT id FROM accounts WHERE name LIKE ?',
					[`%${account}%`]
				);
				if (matchingAccounts.length > 0) {
					const ids = matchingAccounts.map((a) => a.id);
					conditions.push(`account_id IN (${placeholders(ids.length)})`);
					params.push(...ids);
				} else {
					return this.emptyResult(page, limit);
				}
			}

			let transactionIdsFromCategory: number[] | null = null;
			if (category) {
				transactionIdsFromCategory = this.getCategoryTransactionIds(category);
				if (transactionIdsFromCategory.length === 0) {
					return this.emptyResult(page, limit);
				}
			}

			let transactionIdsFromTag: number[] | null = null;
			if (tag) {
				transactionIdsFromTag = this.getTagTransactionIds(tag);
				if (transactionIdsFromTag.length === 0) {
					return this.emptyResult(page, limit);
				}
			}

			if (transactionIdsFromCategory !== null && transactionIdsFromTag !== null) {
				const tagSet = new Set(transactionIdsFromTag);
				const intersection = transactionIdsFromCategory.filter((id) => tagSet.has(id));
				if (intersection.length === 0) {
					return this.emptyResult(page, limit);
				}
				conditions.push(`id IN (${placeholders(intersection.length)})`);
				params.push(...intersection);
			} else if (transactionIdsFromCategory !== null) {
				conditions.push(`id IN (${placeholders(transactionIdsFromCategory.length)})`);
				params.push(...transactionIdsFromCategory);
			} else if (transactionIdsFromTag !== null) {
				conditions.push(`id IN (${placeholders(transactionIdsFromTag.length)})`);
				params.push(...transactionIdsFromTag);
			}
		}

		const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
		const orderByColumn = sort === 'reference' ? 'reference' : 'transaction_date';
		const orderDirection = order === 'desc' ? 'DESC' : 'ASC';

		const itemRows = this.db.all<TransactionRow>(
			`SELECT * FROM transactions ${whereClause}
			 ORDER BY ${orderByColumn} ${orderDirection}
			 LIMIT ? OFFSET ?`,
			[...params, limit, offset]
		);
		const items = itemRows.map(mapTransaction);

		const totalRow = this.db.get<{ value: number }>(
			`SELECT COUNT(*) AS value FROM transactions ${whereClause}`,
			params
		);
		const total = Number(totalRow?.value ?? 0);

		// Calculate sum of filtered line amounts when filters are applied
		let filteredLinesSum: number | null = null;
		const hasFilters = Boolean(filter_expr || category || tag || account || filter.counterparty);

		if (hasFilters && line_level_filter) {
			const allFilteredTxIds = this.db
				.all<{ id: number }>(`SELECT id FROM transactions ${whereClause}`, params)
				.map((t) => t.id);

			if (allFilteredTxIds.length > 0) {
				const txPlaceholders = placeholders(allFilteredTxIds.length);
				if (filterTree) {
					const allLines = this.db
						.all<TransactionLineRow>(
							`SELECT * FROM transaction_lines WHERE transaction_id IN (${txPlaceholders})`,
							allFilteredTxIds
						)
						.map(mapTransactionLine);
					filteredLinesSum = allLines
						.filter((line) => this.lineMatchesFilter(line, filterTree))
						.reduce((acc, line) => acc + line.amount_cents, 0);
				} else if (category) {
					if (category === '~empty~') {
						const row = this.db.get<{ value: number | null }>(
							`SELECT SUM(amount_cents) AS value FROM transaction_lines
							 WHERE transaction_id IN (${txPlaceholders}) AND category_id IS NULL`,
							allFilteredTxIds
						);
						filteredLinesSum = Number(row?.value ?? 0) || 0;
					} else {
						const matchingCategories = this.db.all<{ id: number }>(
							'SELECT id FROM categories WHERE name LIKE ?',
							[`%${category}%`]
						);
						const catIds = matchingCategories.map((c) => c.id);
						if (catIds.length > 0) {
							const row = this.db.get<{ value: number | null }>(
								`SELECT SUM(amount_cents) AS value FROM transaction_lines
								 WHERE transaction_id IN (${txPlaceholders})
								   AND category_id IN (${placeholders(catIds.length)})`,
								[...allFilteredTxIds, ...catIds]
							);
							filteredLinesSum = Number(row?.value ?? 0) || 0;
						} else {
							filteredLinesSum = 0;
						}
					}
				} else {
					const row = this.db.get<{ value: number | null }>(
						`SELECT SUM(amount_cents) AS value FROM transaction_lines
						 WHERE transaction_id IN (${txPlaceholders})`,
						allFilteredTxIds
					);
					filteredLinesSum = Number(row?.value ?? 0) || 0;
				}
			} else {
				filteredLinesSum = 0;
			}
		}

		// Pre-resolve legacy category ids once for line-level filtering.
		let legacyCategoryIds: number[] = [];
		if (line_level_filter && !filterTree && category && category !== '~empty~') {
			legacyCategoryIds = this.db
				.all<{ id: number }>('SELECT id FROM categories WHERE name LIKE ?', [
					`%${category}%`
				])
				.map((c) => c.id);
		}

		const itemsWithLinesAndTags: TransactionWithLines[] = items.map((transaction) => {
			let lines = this.db
				.all<TransactionLineRow>(
					'SELECT * FROM transaction_lines WHERE transaction_id = ?',
					[transaction.id]
				)
				.map(mapTransactionLine);

			if (line_level_filter) {
				if (filterTree) {
					lines = lines.filter((line) => this.lineMatchesFilter(line, filterTree));
				} else if (category) {
					if (category === '~empty~') {
						lines = lines.filter((line) => line.category_id === null);
					} else {
						lines = lines.filter(
							(line) =>
								line.category_id !== null &&
								legacyCategoryIds.includes(line.category_id)
						);
					}
				}
			}

			const tagRows = this.db.all<TagJoinRow>(
				`SELECT tt.tag_id AS tag_id, t.name AS tag_name, t.color AS tag_color
				 FROM transaction_tags tt
				 INNER JOIN tags t ON tt.tag_id = t.id
				 WHERE tt.transaction_id = ?`,
				[transaction.id]
			);

			return {
				...transaction,
				lines,
				tags: tagRows.map((t) => ({
					id: t.tag_id,
					name: t.tag_name,
					color: t.tag_color
				}))
			};
		});

		return {
			items: itemsWithLinesAndTags,
			meta: {
				total,
				page,
				limit,
				pages: Math.ceil(total / limit),
				...(filteredLinesSum !== null && { sum: filteredLinesSum })
			}
		};
	}

	// Evaluate filter tree to get matching transaction IDs
	private evaluateFilterTree(node: FilterNode): number[] {
		if (node.type === 'filter') {
			return this.evaluateFilterNode(node);
		}

		if (node.type === 'group' && node.children && node.children.length > 0) {
			const childResults = node.children.map((child) => this.evaluateFilterTree(child));

			if (node.operator === 'or') {
				const unionSet = new Set<number>();
				childResults.forEach((ids) => ids.forEach((id) => unionSet.add(id)));
				return Array.from(unionSet);
			} else {
				if (childResults.length === 0) return [];
				let result = childResults[0];
				for (let i = 1; i < childResults.length; i++) {
					const set = new Set(childResults[i]);
					result = result.filter((id) => set.has(id));
				}
				return result;
			}
		}

		return [];
	}

	// Evaluate a single filter node
	private evaluateFilterNode(node: FilterNode): number[] {
		let ids: number[];
		if (node.field === 'category') {
			ids = this.getCategoryTransactionIds(node.value || '');
		} else if (node.field === 'tag') {
			ids = this.getTagTransactionIds(node.value || '');
		} else if (node.field === 'account') {
			ids = this.getAccountTransactionIds(node.value || '');
		} else if (node.field === 'counterparty') {
			ids = this.getCounterpartyTransactionIds(node.value || '');
		} else {
			ids = [];
		}

		if (node.negate) {
			const matchSet = new Set(ids);
			return this.getAllTransactionIds().filter((id) => !matchSet.has(id));
		}
		return ids;
	}

	private getAllTransactionIds(): number[] {
		return this.db.all<{ id: number }>('SELECT id FROM transactions').map((t) => t.id);
	}

	// Get transaction IDs matching a category filter
	private getCategoryTransactionIds(categoryValue: string): number[] {
		if (categoryValue === '~empty~') {
			return this.db
				.all<{ transaction_id: number }>(
					'SELECT DISTINCT transaction_id FROM transaction_lines WHERE category_id IS NULL'
				)
				.map((l) => l.transaction_id);
		}

		const matchingCategories = this.db.all<{ id: number }>(
			'SELECT id FROM categories WHERE name LIKE ?',
			[`%${categoryValue}%`]
		);
		if (matchingCategories.length === 0) return [];

		const categoryIds = matchingCategories.map((c) => c.id);
		return this.db
			.all<{ transaction_id: number }>(
				`SELECT DISTINCT transaction_id FROM transaction_lines
				 WHERE category_id IN (${placeholders(categoryIds.length)})`,
				categoryIds
			)
			.map((l) => l.transaction_id);
	}

	// Get transaction IDs matching a tag filter
	private getTagTransactionIds(tagValue: string): number[] {
		if (tagValue === '~empty~') {
			const allTransactions = this.db
				.all<{ id: number }>('SELECT id FROM transactions')
				.map((t) => t.id);
			const txIdsWithTags = new Set(
				this.db
					.all<{ transaction_id: number }>(
						'SELECT DISTINCT transaction_id FROM transaction_tags'
					)
					.map((t) => t.transaction_id)
			);
			return allTransactions.filter((id) => !txIdsWithTags.has(id));
		}

		const matchingTags = this.db.all<{ id: number }>(
			'SELECT id FROM tags WHERE name LIKE ?',
			[`%${tagValue}%`]
		);
		if (matchingTags.length === 0) return [];

		const tagIds = matchingTags.map((t) => t.id);
		return this.db
			.all<{ transaction_id: number }>(
				`SELECT DISTINCT transaction_id FROM transaction_tags
				 WHERE tag_id IN (${placeholders(tagIds.length)})`,
				tagIds
			)
			.map((t) => t.transaction_id);
	}

	// Get transaction IDs matching an account filter (matches name OR account code)
	private getAccountTransactionIds(accountValue: string): number[] {
		const matchingAccounts = this.db.all<{ id: number }>(
			'SELECT id FROM accounts WHERE name LIKE ? OR code LIKE ?',
			[`%${accountValue}%`, `%${accountValue}%`]
		);
		if (matchingAccounts.length === 0) return [];

		const accountIds = matchingAccounts.map((a) => a.id);
		return this.db
			.all<{ id: number }>(
				`SELECT id FROM transactions WHERE account_id IN (${placeholders(accountIds.length)})`,
				accountIds
			)
			.map((t) => t.id);
	}

	// Get transaction IDs matching a counterparty filter (case-insensitive partial match)
	private getCounterpartyTransactionIds(counterpartyValue: string): number[] {
		if (counterpartyValue === '~empty~') {
			return this.db
				.all<{ id: number }>('SELECT id FROM transactions WHERE counterparty IS NULL')
				.map((t) => t.id);
		}

		return this.db
			.all<{ id: number }>('SELECT id FROM transactions WHERE counterparty LIKE ?', [
				`%${counterpartyValue}%`
			])
			.map((t) => t.id);
	}

	// Check if a transaction line matches a filter node (for line-level filtering)
	private lineMatchesFilter(line: TransactionLine, node: FilterNode): boolean {
		if (node.type === 'filter') {
			if (node.field === 'category') {
				return this.lineMatchesCategoryFilter(line, node.value || '', !!node.negate);
			}
			return true;
		}

		if (node.type === 'group' && node.children && node.children.length > 0) {
			const childResults = node.children.map((child) => this.lineMatchesFilter(line, child));
			if (node.operator === 'or') {
				return childResults.some((result) => result);
			} else {
				return childResults.every((result) => result);
			}
		}

		return false;
	}

	// Check if a line matches a category filter
	private lineMatchesCategoryFilter(
		line: TransactionLine,
		categoryValue: string,
		negate = false
	): boolean {
		let matches: boolean;
		if (categoryValue === '~empty~') {
			matches = line.category_id === null;
		} else {
			const categoryIds = this.db
				.all<{ id: number }>('SELECT id FROM categories WHERE name LIKE ?', [
					`%${categoryValue}%`
				])
				.map((c) => c.id);
			matches = line.category_id !== null && categoryIds.includes(line.category_id);
		}
		return negate ? !matches : matches;
	}

	async findById(id: number): Promise<TransactionWithLines | null> {
		const row = this.db.get<TransactionRow>('SELECT * FROM transactions WHERE id = ? LIMIT 1', [
			id
		]);
		if (!row) return null;
		const transaction = mapTransaction(row);

		const lines = this.db
			.all<TransactionLineRow>(
				'SELECT * FROM transaction_lines WHERE transaction_id = ?',
				[id]
			)
			.map(mapTransactionLine);

		const tagRows = this.db.all<TagJoinRow>(
			`SELECT tt.tag_id AS tag_id, t.name AS tag_name, t.color AS tag_color
			 FROM transaction_tags tt
			 INNER JOIN tags t ON tt.tag_id = t.id
			 WHERE tt.transaction_id = ?`,
			[id]
		);

		return {
			...transaction,
			lines,
			tags: tagRows.map((t) => ({
				id: t.tag_id,
				name: t.tag_name,
				color: t.tag_color
			}))
		};
	}

	private insertLines(
		db: Database,
		transactionId: number,
		lines: TransactionLineInput[]
	): TransactionLine[] {
		return lines.map((line) => {
			const row = db.get<TransactionLineRow>(
				`INSERT INTO transaction_lines
				 (transaction_id, category_id, description, amount_cents,
				  original_amount_cents, original_currency, exchange_rate_thousandths)
				 VALUES (?, ?, ?, ?, ?, ?, ?)
				 RETURNING *`,
				[
					transactionId,
					line.category_id ?? null,
					line.description ?? null,
					line.amount_cents,
					line.original_amount_cents ?? null,
					line.original_currency ?? null,
					line.exchange_rate_thousandths ?? null
				]
			);
			return mapTransactionLine(row!);
		});
	}

	async create(
		data: NewTransaction,
		lines: TransactionLineInput[]
	): Promise<TransactionWithLines> {
		return this.db.transaction(() => {
			const row = this.db.get<TransactionRow>(
				`INSERT INTO transactions
				 (transaction_date, posting_date, account_id, counterparty, total_cents,
				  receipt_currency, receipt_total_cents, exchange_rate_thousandths,
				  reference, memo, status)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 RETURNING *`,
				[
					toUnixSeconds(data.transaction_date),
					toNullableUnixSeconds(data.posting_date),
					data.account_id,
					data.counterparty ?? null,
					data.total_cents,
					data.receipt_currency ?? null,
					data.receipt_total_cents ?? null,
					data.exchange_rate_thousandths ?? null,
					data.reference ?? null,
					data.memo ?? null,
					data.status ?? 'draft'
				]
			);
			const transaction = mapTransaction(row!);
			const createdLines = this.insertLines(this.db, transaction.id, lines);
			return {
				...transaction,
				lines: createdLines
			};
		});
	}

	async update(
		id: number,
		data: Partial<NewTransaction>,
		lines?: TransactionLineInput[]
	): Promise<TransactionWithLines | null> {
		return this.db.transaction(() => {
			const fields: Record<string, (value: any) => any> = {
				transaction_date: (value) => toUnixSeconds(value),
				posting_date: (value) => (value === null ? null : toUnixSeconds(value)),
				account_id: (value) => value,
				counterparty: (value) => value ?? null,
				total_cents: (value) => value,
				receipt_currency: (value) => value ?? null,
				receipt_total_cents: (value) => value ?? null,
				exchange_rate_thousandths: (value) => value ?? null,
				reference: (value) => value ?? null,
				memo: (value) => value ?? null,
				status: (value) => value
			};

			const sets: string[] = [];
			const params: QueryParams = [];
			for (const [key, convert] of Object.entries(fields)) {
				const value = (data as Record<string, any>)[key];
				if (value !== undefined) {
					sets.push(`${key} = ?`);
					params.push(convert(value));
				}
			}
			sets.push('updated_at = unixepoch()');
			params.push(id);

			const row = this.db.get<TransactionRow>(
				`UPDATE transactions SET ${sets.join(', ')} WHERE id = ? RETURNING *`,
				params
			);
			if (!row) return null;
			const transaction = mapTransaction(row);

			if (lines) {
				this.db.run('DELETE FROM transaction_lines WHERE transaction_id = ?', [id]);
				const createdLines = this.insertLines(this.db, id, lines);
				return {
					...transaction,
					lines: createdLines
				};
			}

			const existingLines = this.db
				.all<TransactionLineRow>(
					'SELECT * FROM transaction_lines WHERE transaction_id = ?',
					[id]
				)
				.map(mapTransactionLine);

			return {
				...transaction,
				lines: existingLines
			};
		});
	}

	async delete(id: number): Promise<boolean> {
		const result = this.db.run('DELETE FROM transactions WHERE id = ?', [id]);
		return result.changes > 0;
	}

	async addTag(transactionId: number, tagId: number): Promise<void> {
		this.db.run(
			'INSERT INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)',
			[transactionId, tagId]
		);
	}
}
