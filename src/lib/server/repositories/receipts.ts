import type { Database, QueryParams } from '$lib/server/db';
import {
	mapReceipt,
	mapReceiptItem,
	type ReceiptItemRow,
	type ReceiptRow
} from '$lib/server/db/mappers';
import type {
	NewReceipt,
	Receipt,
	ReceiptItem,
	ReceiptItemStatus,
	ReceiptStatus
} from '$lib/server/db/schema';

export interface ReceiptUpdate {
	status?: ReceiptStatus;
	extracted_json?: string | null;
	matches_json?: string | null;
	matched_transaction_id?: number | null;
	error?: string | null;
}

export class ReceiptRepository {
	constructor(private db: Database) {}

	async create(data: NewReceipt): Promise<Receipt> {
		const row = this.db.get<ReceiptRow>(
			`INSERT INTO receipts (filename, file_path, mime_type, file_size, status, error)
			 VALUES (?, ?, ?, ?, ?, ?)
			 RETURNING *`,
			[
				data.filename,
				data.file_path,
				data.mime_type,
				data.file_size,
				data.status ?? 'uploaded',
				data.error ?? null
			]
		);
		return mapReceipt(row!);
	}

	async findById(id: number): Promise<Receipt | null> {
		const row = this.db.get<ReceiptRow>('SELECT * FROM receipts WHERE id = ? LIMIT 1', [id]);
		return row ? mapReceipt(row) : null;
	}

	async findAll(options: { status?: ReceiptStatus; limit?: number } = {}): Promise<Receipt[]> {
		const params: QueryParams = [];
		let where = '';
		if (options.status) {
			where = 'WHERE status = ?';
			params.push(options.status);
		}
		const limit = options.limit ?? 100;
		return this.db
			.all<ReceiptRow>(
				`SELECT * FROM receipts ${where} ORDER BY created_at DESC, id DESC LIMIT ?`,
				[...params, limit]
			)
			.map(mapReceipt);
	}

	async update(id: number, data: ReceiptUpdate): Promise<Receipt | null> {
		const sets: string[] = [];
		const params: QueryParams = [];

		if (data.status !== undefined) {
			sets.push('status = ?');
			params.push(data.status);
		}
		if (data.extracted_json !== undefined) {
			sets.push('extracted_json = ?');
			params.push(data.extracted_json);
		}
		if (data.matches_json !== undefined) {
			sets.push('matches_json = ?');
			params.push(data.matches_json);
		}
		if (data.matched_transaction_id !== undefined) {
			sets.push('matched_transaction_id = ?');
			params.push(data.matched_transaction_id);
		}
		if (data.error !== undefined) {
			sets.push('error = ?');
			params.push(data.error);
		}
		sets.push('updated_at = unixepoch()');
		params.push(id);

		const row = this.db.get<ReceiptRow>(
			`UPDATE receipts SET ${sets.join(', ')} WHERE id = ? RETURNING *`,
			params
		);
		return row ? mapReceipt(row) : null;
	}

	async delete(id: number): Promise<boolean> {
		const result = this.db.run('DELETE FROM receipts WHERE id = ?', [id]);
		return result.changes > 0;
	}

	async countByFilePath(filePath: string): Promise<number> {
		const row = this.db.get<{ value: number }>(
			'SELECT COUNT(*) AS value FROM receipts WHERE file_path = ?',
			[filePath]
		);
		return Number(row?.value ?? 0);
	}

	async createItems(
		receiptId: number,
		items: Array<{
			extracted_json: string | null;
			matches_json: string | null;
			matched_transaction_id?: number | null;
			status?: ReceiptItemStatus;
		}>
	): Promise<ReceiptItem[]> {
		return this.db.transaction(() =>
			items.map((item, index) => {
				const row = this.db.get<ReceiptItemRow>(
					`INSERT INTO receipt_items
					 (receipt_id, item_index, extracted_json, matches_json, matched_transaction_id, status)
					 VALUES (?, ?, ?, ?, ?, ?)
					 RETURNING *`,
					[
						receiptId,
						index,
						item.extracted_json,
						item.matches_json,
						item.matched_transaction_id ?? null,
						item.status ?? 'pending'
					]
				);
				return mapReceiptItem(row!);
			})
		);
	}

	async findItems(receiptId: number): Promise<ReceiptItem[]> {
		return this.db
			.all<ReceiptItemRow>(
				'SELECT * FROM receipt_items WHERE receipt_id = ? ORDER BY item_index ASC, id ASC',
				[receiptId]
			)
			.map(mapReceiptItem);
	}

	async findItem(receiptId: number, itemId: number): Promise<ReceiptItem | null> {
		const row = this.db.get<ReceiptItemRow>(
			'SELECT * FROM receipt_items WHERE receipt_id = ? AND id = ? LIMIT 1',
			[receiptId, itemId]
		);
		return row ? mapReceiptItem(row) : null;
	}

	async updateItem(
		id: number,
		data: {
			matched_transaction_id?: number | null;
			status?: ReceiptItemStatus;
			matches_json?: string | null;
		}
	): Promise<ReceiptItem | null> {
		const sets: string[] = [];
		const params: QueryParams = [];
		if (data.matched_transaction_id !== undefined) {
			sets.push('matched_transaction_id = ?');
			params.push(data.matched_transaction_id);
		}
		if (data.status !== undefined) {
			sets.push('status = ?');
			params.push(data.status);
		}
		if (data.matches_json !== undefined) {
			sets.push('matches_json = ?');
			params.push(data.matches_json);
		}
		sets.push('updated_at = unixepoch()');
		params.push(id);
		const row = this.db.get<ReceiptItemRow>(
			`UPDATE receipt_items SET ${sets.join(', ')} WHERE id = ? RETURNING *`,
			params
		);
		return row ? mapReceiptItem(row) : null;
	}

	async deleteItems(receiptId: number): Promise<number> {
		const result = this.db.run('DELETE FROM receipt_items WHERE receipt_id = ?', [receiptId]);
		return result.changes;
	}
}
