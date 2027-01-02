import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as listReviews } from '../../src/routes/api/ai/reviews/+server';
import { POST as acceptReview } from '../../src/routes/api/ai/reviews/[id]/accept/+server';
import { POST as rejectReview } from '../../src/routes/api/ai/reviews/[id]/reject/+server';
import { POST as approveReview } from '../../src/routes/api/ai/reviews/[id]/approve/+server';
import { POST as approveAllReviews } from '../../src/routes/api/ai/reviews/approve-all/+server';
import { GET as getEnrichmentStatus } from '../../src/routes/api/ai/enrichment/status/+server';
import { POST as processEnrichment } from '../../src/routes/api/ai/enrichment/process/+server';
import { AiTransactionAnalysisRepository } from '../../src/lib/server/repositories/ai-analyses';
import { TransactionRepository } from '../../src/lib/server/repositories/transactions';
import { callHandler, readJson } from '../helpers/api';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { seedAccount, seedTag, seedTransaction } from '../helpers/seed';

describe('AI reviews and enrichment API', () => {
	let testDb: TestDatabase;
	let analyses: AiTransactionAnalysisRepository;

	beforeEach(() => {
		testDb = createTestDb();
		analyses = new AiTransactionAnalysisRepository(testDb.db);
	});

	afterEach(() => {
		testDb.close();
	});

	async function seedCompletedAnalysis(code = '1111', tagName = 'work') {
		const account = await seedAccount(testDb.db, { code });
		const tag = await seedTag(testDb.db, { name: tagName });
		const tx = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-15T00:00:00Z'),
			counterparty: 'Imported Merchant',
			total_cents: 500
		});
		const analysis = await analyses.enqueue(tx.id!);
		await analyses.claimPending(10);
		await analyses.markComplete(
			analysis.id,
			JSON.stringify({
				version: 1,
				model: 'm',
				suggestions: [
					{
						key: `tag:${tag.id}`,
						type: 'tag',
						tag_id: tag.id,
						confidence: 0.6,
						rationale: 'Similar history',
						status: 'pending'
					}
				]
			}),
			'm'
		);
		return { account, tag, tx, analysis };
	}

	it('lists reviews and accepts/rejects specific suggestions', async () => {
		const { tag, tx, analysis } = await seedCompletedAnalysis();
		const list = await callHandler({
			handler: listReviews,
			db: testDb.db,
			url: 'http://localhost/api/ai/reviews'
		});
		expect(list.status).toBe(200);
		const listBody = await readJson(list);
		expect(listBody.data).toHaveLength(1);
		expect(listBody.data[0]).toMatchObject({
			id: analysis.id,
			transactionId: tx.id,
			suggestions: { suggestions: [{ key: `tag:${tag.id}`, status: 'pending' }] }
		});

		const acceptInvalidId = await callHandler({
			handler: acceptReview,
			db: testDb.db,
			params: { id: 'abc' },
			method: 'POST',
			body: { keys: [`tag:${tag.id}`] }
		});
		expect(acceptInvalidId.status).toBe(400);
		const invalidBody = await callHandler({
			handler: acceptReview,
			db: testDb.db,
			params: { id: String(analysis.id) },
			method: 'POST',
			body: { keys: 'not-array' }
		});
		expect(invalidBody.status).toBe(400);
		const missing = await callHandler({
			handler: acceptReview,
			db: testDb.db,
			params: { id: '99999' },
			method: 'POST',
			body: { keys: ['x'] }
		});
		expect(missing.status).toBe(404);

		const accepted = await callHandler({
			handler: acceptReview,
			db: testDb.db,
			params: { id: String(analysis.id) },
			method: 'POST',
			body: { keys: [`tag:${tag.id}`] }
		});
		expect(accepted.status).toBe(200);
		expect((await readJson(accepted)).data.suggestions.suggestions[0].status).toBe('applied');
		const txFull = await new TransactionRepository(testDb.db).findById(tx.id!);
		expect(txFull?.tags?.map((t) => t.id)).toEqual([tag.id]);

		const { analysis: analysis2, transaction } = await (async () => {
			const result = await seedCompletedAnalysis('2222', 'work-2');
			return { analysis: result.analysis, transaction: result.tx };
		})();
		const rejectInvalidId = await callHandler({
			handler: rejectReview,
			db: testDb.db,
			params: { id: 'abc' },
			method: 'POST',
			body: { keys: ['x'] }
		});
		expect(rejectInvalidId.status).toBe(400);
		const rejectInvalidBody = await callHandler({
			handler: rejectReview,
			db: testDb.db,
			params: { id: String(analysis2.id) },
			method: 'POST',
			body: { keys: 'bad' }
		});
		expect(rejectInvalidBody.status).toBe(400);
		const missingReject = await callHandler({
			handler: rejectReview,
			db: testDb.db,
			params: { id: '99999' },
			method: 'POST',
			body: { keys: ['x'] }
		});
		expect(missingReject.status).toBe(404);
		const rejected = await callHandler({
			handler: rejectReview,
			db: testDb.db,
			params: { id: String(analysis2.id) },
			method: 'POST',
			body: { reject_all: true }
		});
		expect(rejected.status).toBe(200);
		expect((await readJson(rejected)).data.suggestions.suggestions[0].status).toBe('rejected');
		expect(transaction.id).toBeDefined();
	});

	it('approves individual reviews and all pending reviews, hiding them from the queue', async () => {
		const first = await seedCompletedAnalysis('3333', 'approve-tag-1');
		const second = await seedCompletedAnalysis('4444', 'approve-tag-2');

		const invalidId = await callHandler({
			handler: approveReview,
			db: testDb.db,
			params: { id: 'abc' },
			method: 'POST'
		});
		expect(invalidId.status).toBe(400);
		const missing = await callHandler({
			handler: approveReview,
			db: testDb.db,
			params: { id: '99999' },
			method: 'POST'
		});
		expect(missing.status).toBe(404);

		const approved = await callHandler({
			handler: approveReview,
			db: testDb.db,
			params: { id: String(first.analysis.id) },
			method: 'POST'
		});
		expect(approved.status).toBe(200);
		const approvedBody = await readJson(approved);
		expect(approvedBody.data.id).toBe(first.analysis.id);
		expect(approvedBody.data.approvedAt).toBeTruthy();

		const afterFirst = await callHandler({
			handler: listReviews,
			db: testDb.db,
			url: 'http://localhost/api/ai/reviews'
		});
		const afterFirstIds = (await readJson(afterFirst)).data.map((review: any) => review.id);
		expect(afterFirstIds).not.toContain(first.analysis.id);
		expect(afterFirstIds).toContain(second.analysis.id);
		expect(afterFirstIds).toHaveLength(1);

		const rawFirst = JSON.parse(
			(await analyses.findById(first.analysis.id))!.suggestions_json!
		);
		expect(rawFirst.suggestions.every((suggestion: any) => suggestion.status === 'rejected')).toBe(
			true
		);

		const approveAll = await callHandler({
			handler: approveAllReviews,
			db: testDb.db,
			method: 'POST'
		});
		expect(approveAll.status).toBe(200);
		expect((await readJson(approveAll)).data.approved).toBe(1);
		const afterAll = await callHandler({
			handler: listReviews,
			db: testDb.db,
			url: 'http://localhost/api/ai/reviews'
		});
		expect((await readJson(afterAll)).data).toEqual([]);

		const approveFailure = await callHandler({
			handler: approveReview,
			db: null,
			params: { id: String(first.analysis.id) },
			method: 'POST'
		});
		expect(approveFailure.status).toBe(500);
		const approveAllFailure = await callHandler({
			handler: approveAllReviews,
			db: null,
			method: 'POST'
		});
		expect(approveAllFailure.status).toBe(500);
	});

	it('returns enrichment queue status and starts processing', async () => {
		const status = await callHandler({ handler: getEnrichmentStatus, db: testDb.db });
		expect(status.status).toBe(200);
		expect((await readJson(status)).data).toEqual({
			pending: 0,
			processing: 0,
			complete: 0,
			failed: 0
		});

		const process = await callHandler({
			handler: processEnrichment,
			db: testDb.db,
			method: 'POST'
		});
		expect(process.status).toBe(200);
		expect((await readJson(process)).data).toMatchObject({ started: true });
	});

	it('handles DB errors in review and status endpoints', async () => {
		const reviewsFailure = await callHandler({ handler: listReviews, db: null });
		expect(reviewsFailure.status).toBe(500);
		expect((await readJson(reviewsFailure)).error.message).toBe('Failed to load AI reviews');

		const { EnrichmentService, ReviewError } = await import('../../src/lib/server/services/enrichment');
		vi.spyOn(EnrichmentService.prototype, 'listReviews').mockRejectedValueOnce(
			new ReviewError('review failure', 400, 'REVIEW')
		);
		const handled = await callHandler({ handler: listReviews, db: testDb.db });
		expect(handled.status).toBe(400);
		expect((await readJson(handled)).error).toMatchObject({ code: 'REVIEW', message: 'review failure' });
		vi.restoreAllMocks();

		const acceptFailure = await callHandler({
			handler: acceptReview,
			db: null,
			params: { id: '1' },
			method: 'POST',
			body: { keys: ['x'] }
		});
		expect(acceptFailure.status).toBe(500);
		const rejectFailure = await callHandler({
			handler: rejectReview,
			db: null,
			params: { id: '1' },
			method: 'POST',
			body: { keys: ['x'] }
		});
		expect(rejectFailure.status).toBe(500);
		const statusFailure = await callHandler({ handler: getEnrichmentStatus, db: null });
		expect(statusFailure.status).toBe(500);
		const processFailure = await callHandler({
			handler: processEnrichment,
			db: null,
			method: 'POST'
		});
		expect(processFailure.status).toBe(500);
	});
});
