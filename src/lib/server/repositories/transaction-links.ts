import type { Database } from '$lib/server/db';
import { mapTransactionLink, type TransactionLinkRow } from '$lib/server/db/mappers';
import type { NewTransactionLink, TransactionLink } from '$lib/server/db/schema';

export class TransactionLinkRepository {
	constructor(private db: Database) {}

	async create(data: NewTransactionLink): Promise<TransactionLink> {
		const row = this.db.get<TransactionLinkRow>(
			`INSERT INTO transaction_links
			 (transaction_id, related_transaction_id, relationship, source)
			 VALUES (?, ?, ?, ?)
			 ON CONFLICT(transaction_id, related_transaction_id, relationship)
			 DO UPDATE SET updated_at = unixepoch()
			 RETURNING *`,
			[
				data.transaction_id,
				data.related_transaction_id,
				data.relationship,
				data.source ?? 'ai'
			]
		);
		return mapTransactionLink(row!);
	}

	async findById(id: number): Promise<TransactionLink | null> {
		const row = this.db.get<TransactionLinkRow>(
			'SELECT * FROM transaction_links WHERE id = ? LIMIT 1',
			[id]
		);
		return row ? mapTransactionLink(row) : null;
	}

	async findByTransactionId(transactionId: number): Promise<TransactionLink[]> {
		return this.db
			.all<TransactionLinkRow>(
				`SELECT * FROM transaction_links
				 WHERE transaction_id = ? OR related_transaction_id = ?
				 ORDER BY id ASC`,
				[transactionId, transactionId]
			)
			.map(mapTransactionLink);
	}

	async findByTransactionAndRelated(
		transactionId: number,
		relatedTransactionId: number
	): Promise<TransactionLink[]> {
		return this.db
			.all<TransactionLinkRow>(
				`SELECT * FROM transaction_links
				 WHERE (transaction_id = ? AND related_transaction_id = ?)
				    OR (transaction_id = ? AND related_transaction_id = ?)`,
				[transactionId, relatedTransactionId, relatedTransactionId, transactionId]
			)
			.map(mapTransactionLink);
	}

	async delete(id: number): Promise<boolean> {
		const result = this.db.run('DELETE FROM transaction_links WHERE id = ?', [id]);
		return result.changes > 0;
	}
}
