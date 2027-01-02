import type { Database, QueryParams } from '$lib/server/db';
import {
	mapAiTransactionAnalysis,
	type AiTransactionAnalysisRow
} from '$lib/server/db/mappers';
import type { AiAnalysisStatus, AiTransactionAnalysis } from '$lib/server/db/schema';

export interface AiAnalysisStatusCounts {
	pending: number;
	processing: number;
	complete: number;
	failed: number;
}

export class AiTransactionAnalysisRepository {
	constructor(private db: Database) {}

	async enqueue(transactionId: number): Promise<AiTransactionAnalysis> {
		const row = this.db.get<AiTransactionAnalysisRow>(
			`INSERT INTO ai_transaction_analyses (transaction_id, status)
			 VALUES (?, 'pending')
			 ON CONFLICT(transaction_id) DO NOTHING
			 RETURNING *`,
			[transactionId]
		);
		if (row) return mapAiTransactionAnalysis(row);
		const existing = this.db.get<AiTransactionAnalysisRow>(
			'SELECT * FROM ai_transaction_analyses WHERE transaction_id = ? LIMIT 1',
			[transactionId]
		);
		return mapAiTransactionAnalysis(existing!);
	}

	async findById(id: number): Promise<AiTransactionAnalysis | null> {
		const row = this.db.get<AiTransactionAnalysisRow>(
			'SELECT * FROM ai_transaction_analyses WHERE id = ? LIMIT 1',
			[id]
		);
		return row ? mapAiTransactionAnalysis(row) : null;
	}

	async findByTransactionId(transactionId: number): Promise<AiTransactionAnalysis | null> {
		const row = this.db.get<AiTransactionAnalysisRow>(
			'SELECT * FROM ai_transaction_analyses WHERE transaction_id = ? LIMIT 1',
			[transactionId]
		);
		return row ? mapAiTransactionAnalysis(row) : null;
	}

	async findAll(
		options: { status?: AiAnalysisStatus; limit?: number; unapprovedOnly?: boolean } = {}
	): Promise<AiTransactionAnalysis[]> {
		const params: QueryParams = [];
		const conditions: string[] = [];
		if (options.status) {
			conditions.push('status = ?');
			params.push(options.status);
		}
		if (options.unapprovedOnly) {
			conditions.push('approved_at IS NULL');
		}
		const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
		const limit = options.limit ?? 200;
		return this.db
			.all<AiTransactionAnalysisRow>(
				`SELECT * FROM ai_transaction_analyses ${where}
				 ORDER BY updated_at DESC, id DESC LIMIT ?`,
				[...params, limit]
			)
			.map(mapAiTransactionAnalysis);
	}

	async approve(id: number): Promise<AiTransactionAnalysis | null> {
		const row = this.db.get<AiTransactionAnalysisRow>(
			`UPDATE ai_transaction_analyses
			 SET approved_at = COALESCE(approved_at, unixepoch()),
			     updated_at = unixepoch()
			 WHERE id = ?
			 RETURNING *`,
			[id]
		);
		return row ? mapAiTransactionAnalysis(row) : null;
	}

	async approveAll(): Promise<number> {
		const result = this.db.run(
			`UPDATE ai_transaction_analyses
			 SET approved_at = unixepoch(), updated_at = unixepoch()
			 WHERE approved_at IS NULL`
		);
		return result.changes;
	}

	async claimPending(limit = 20, staleAfterSeconds = 300): Promise<AiTransactionAnalysis[]> {
		return this.db.transaction(() => {
			this.db.run(
				`UPDATE ai_transaction_analyses
				 SET status = 'pending', processing_started_at = NULL, updated_at = unixepoch()
				 WHERE status = 'processing'
				   AND processing_started_at IS NOT NULL
				   AND processing_started_at <= unixepoch() - ?`,
				[staleAfterSeconds]
			);

			const rows = this.db.all<AiTransactionAnalysisRow>(
				`SELECT * FROM ai_transaction_analyses
				 WHERE status = 'pending'
				   AND (next_attempt_at IS NULL OR next_attempt_at <= unixepoch())
				 ORDER BY id ASC
				 LIMIT ?`,
				[limit]
			);
			return rows.map((row) => {
				const claimed = this.db.get<AiTransactionAnalysisRow>(
					`UPDATE ai_transaction_analyses
					 SET status = 'processing',
					     attempts = attempts + 1,
					     processing_started_at = unixepoch(),
					     updated_at = unixepoch()
					 WHERE id = ? AND status = 'pending'
					 RETURNING *`,
					[row.id]
				);
				return claimed ? mapAiTransactionAnalysis(claimed) : null;
			}).filter((row): row is AiTransactionAnalysis => row !== null);
		});
	}

	async markComplete(
		id: number,
		suggestionsJson: string | null,
		model: string | null
	): Promise<AiTransactionAnalysis | null> {
		const row = this.db.get<AiTransactionAnalysisRow>(
			`UPDATE ai_transaction_analyses
			 SET status = 'complete',
			     suggestions_json = ?,
			     model = ?,
			     error = NULL,
			     processing_started_at = NULL,
			     next_attempt_at = NULL,
			     updated_at = unixepoch()
			 WHERE id = ?
			 RETURNING *`,
			[suggestionsJson, model, id]
		);
		return row ? mapAiTransactionAnalysis(row) : null;
	}

	async markFailed(
		id: number,
		error: string,
		model: string | null,
		retryAfterSeconds: number | null = null
	): Promise<AiTransactionAnalysis | null> {
		if (retryAfterSeconds !== null) {
			const row = this.db.get<AiTransactionAnalysisRow>(
				`UPDATE ai_transaction_analyses
				 SET status = 'pending',
				     error = ?,
				     model = ?,
				     processing_started_at = NULL,
				     next_attempt_at = unixepoch() + ?,
				     updated_at = unixepoch()
				 WHERE id = ?
				 RETURNING *`,
				[error, model, retryAfterSeconds, id]
			);
			return row ? mapAiTransactionAnalysis(row) : null;
		}
		const row = this.db.get<AiTransactionAnalysisRow>(
			`UPDATE ai_transaction_analyses
			 SET status = 'failed',
			     error = ?,
			     model = ?,
			     processing_started_at = NULL,
			     updated_at = unixepoch()
			 WHERE id = ?
			 RETURNING *`,
			[error, model, id]
		);
		return row ? mapAiTransactionAnalysis(row) : null;
	}

	async updateSuggestions(id: number, suggestionsJson: string): Promise<AiTransactionAnalysis | null> {
		const row = this.db.get<AiTransactionAnalysisRow>(
			`UPDATE ai_transaction_analyses
			 SET suggestions_json = ?, updated_at = unixepoch()
			 WHERE id = ?
			 RETURNING *`,
			[suggestionsJson, id]
		);
		return row ? mapAiTransactionAnalysis(row) : null;
	}

	async countByStatus(): Promise<AiAnalysisStatusCounts> {
		const rows = this.db.all<{ status: string; value: number }>(
			'SELECT status, COUNT(*) AS value FROM ai_transaction_analyses GROUP BY status'
		);
		const counts: AiAnalysisStatusCounts = { pending: 0, processing: 0, complete: 0, failed: 0 };
		for (const row of rows) {
			if (row.status in counts) {
				counts[row.status as keyof AiAnalysisStatusCounts] = Number(row.value);
			}
		}
		return counts;
	}
}
