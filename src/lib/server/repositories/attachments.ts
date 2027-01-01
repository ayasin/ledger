import type { Database } from '$lib/server/db';
import { mapAttachment, type AttachmentRow } from '$lib/server/db/mappers';
import type { Attachment, NewAttachment } from '$lib/server/db/schema';

export class AttachmentRepository {
	constructor(private db: Database) {}

	async countByFilePath(filePath: string): Promise<number> {
		const row = this.db.get<{ value: number }>(
			'SELECT COUNT(*) AS value FROM attachments WHERE file_path = ?',
			[filePath]
		);
		return Number(row?.value ?? 0);
	}

	async findByTransactionId(transactionId: number): Promise<Attachment[]> {
		return this.db
			.all<AttachmentRow>(
				'SELECT * FROM attachments WHERE transaction_id = ?',
				[transactionId]
			)
			.map(mapAttachment);
	}

	async findById(id: number): Promise<Attachment | null> {
		const row = this.db.get<AttachmentRow>(
			'SELECT * FROM attachments WHERE id = ? LIMIT 1',
			[id]
		);
		return row ? mapAttachment(row) : null;
	}

	async create(data: NewAttachment): Promise<Attachment> {
		const row = this.db.get<AttachmentRow>(
			`INSERT INTO attachments
			 (transaction_id, filename, file_path, file_size, mime_type, description)
			 VALUES (?, ?, ?, ?, ?, ?)
			 RETURNING *`,
			[
				data.transaction_id,
				data.filename,
				data.file_path,
				data.file_size,
				data.mime_type,
				data.description ?? null
			]
		);
		return mapAttachment(row!);
	}

	async delete(id: number): Promise<boolean> {
		const result = this.db.run('DELETE FROM attachments WHERE id = ?', [id]);
		return result.changes > 0;
	}

	async deleteByTransactionId(transactionId: number): Promise<number> {
		const result = this.db.run(
			'DELETE FROM attachments WHERE transaction_id = ?',
			[transactionId]
		);
		return result.changes;
	}
}
