import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	EnrichmentService,
	ReviewError,
	kickEnrichmentWorker
} from '../../src/lib/server/services/enrichment';
import { AiTransactionAnalysisRepository } from '../../src/lib/server/repositories/ai-analyses';
import { TransactionLinkRepository } from '../../src/lib/server/repositories/transaction-links';
import { TransactionRepository } from '../../src/lib/server/repositories/transactions';
import { TagRepository } from '../../src/lib/server/repositories/tags';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { seedAccount, seedCategory, seedTag, seedTransaction } from '../helpers/seed';

function toolResponse(results: any[]) {
	return {
		data: { results },
		model: 'deepseek-v4.1-flash:1214'
	};
}

function emptyResult(transactionId: number) {
	return {
		transaction_id: transactionId,
		category_suggestions: [],
		tag_suggestions: [],
		new_tag_suggestions: [],
		multi_currency_suggestion: null,
		fee_suggestion: null
	};
}

describe('EnrichmentService', () => {
	let testDb: TestDatabase;
	let aiService: { requestStructured: ReturnType<typeof vi.fn> };
	let service: EnrichmentService;
	let analyses: AiTransactionAnalysisRepository;
	let txRepo: TransactionRepository;

	beforeEach(() => {
		testDb = createTestDb();
		aiService = { requestStructured: vi.fn() };
		service = new EnrichmentService(testDb.db, { aiService: aiService as any });
		analyses = new AiTransactionAnalysisRepository(testDb.db);
		txRepo = new TransactionRepository(testDb.db);
	});

	afterEach(() => {
		testDb.close();
		vi.unstubAllGlobals();
	});

	async function enqueueAndClaim(transactionId: number) {
		return analyses.enqueue(transactionId);
	}

	it('auto-applies missing categories/additive tags and queues conflicts, new tags, and low confidence', async () => {
		const account = await seedAccount(testDb.db, { code: '4242', name: 'Visa' });
		const food = await seedCategory(testDb.db, { name: 'Food' });
		const travel = await seedCategory(testDb.db, { name: 'Travel' });
		const work = await seedTag(testDb.db, { name: 'work' });
		const personal = await seedTag(testDb.db, { name: 'personal' });
		const history = await seedTransaction(testDb.db, account.id!, {
			counterparty: 'UBER TRIP',
			total_cents: 1000,
			category_id: food.id!
		});
		await txRepo.addTag(history.id!, work.id);

		const target = await txRepo.create(
			{
				transaction_date: new Date('2025-01-15T00:00:00Z'),
				account_id: account.id!,
				counterparty: 'UBER TRIP',
				total_cents: 1000,
				status: 'posted'
			} as any,
			[
				{ description: 'Ride', amount_cents: 600, category_id: null },
				{ description: 'Fee line', amount_cents: 400, category_id: travel.id! }
			]
		);
		await enqueueAndClaim(target.id!);
		aiService.requestStructured.mockResolvedValue(
			toolResponse([
				{
					transaction_id: target.id!,
					category_suggestions: [
						{ line_id: target.lines[0].id, category_id: food.id!, confidence: 0.92, rationale: 'History' },
						{ line_id: target.lines[1].id, category_id: food.id!, confidence: 0.95, rationale: 'Conflict' }
					],
					tag_suggestions: [
						{ tag_id: work.id, confidence: 0.9, rationale: 'Common tag' },
						{ tag_id: personal.id, confidence: 0.4, rationale: 'Maybe' }
					],
					new_tag_suggestions: [{ name: 'uber', confidence: 0.95, rationale: 'New tag' }],
					multi_currency_suggestion: null,
					fee_suggestion: null
				}
			])
		);

		const result = await service.processNextBatch(20);
		expect(result).toEqual({ processed: 1, failed: 0, claimed: 1 });

		expect(aiService.requestStructured.mock.calls[0][0].reasoningEffort).toBeUndefined();
		expect(aiService.requestStructured.mock.calls[0][0].maxTokens).toBe(250_000);
		const contextPayload = JSON.parse(aiService.requestStructured.mock.calls[0][0].userContent);
		expect(contextPayload.transactions[0].transaction).toMatchObject({ id: target.id });
		expect(contextPayload.transactions[0].patterns.categories[0]).toMatchObject({
			category_id: food.id,
			count: 1
		});
		expect(contextPayload.allowed.categories.map((c: any) => c.id)).toEqual(
			expect.arrayContaining([food.id, travel.id])
		);

		const full = await txRepo.findById(target.id!);
		expect(full!.lines.find((l) => l.id === target.lines[0].id)?.category_id).toBe(food.id);
		expect(full!.lines.find((l) => l.id === target.lines[1].id)?.category_id).toBe(travel.id);
		expect(full!.tags?.map((t) => t.id)).toEqual([work.id]);

		const analysis = await analyses.findByTransactionId(target.id!);
		expect(analysis?.status).toBe('complete');
		const stored = JSON.parse(analysis!.suggestions_json!);
		expect(stored.suggestions).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ type: 'category', line_id: target.lines[0].id, status: 'applied' }),
				expect.objectContaining({ type: 'category', line_id: target.lines[1].id, status: 'pending' }),
				expect.objectContaining({ type: 'tag', tag_id: work.id, status: 'applied' }),
				expect.objectContaining({ type: 'tag', tag_id: personal.id, status: 'pending' }),
				expect.objectContaining({ type: 'new_tag', name: 'uber', status: 'pending' })
			])
		);
		await expect(service.getQueueStatus()).resolves.toEqual({
			pending: 0,
			processing: 0,
			complete: 1,
			failed: 0
		});
	});

	it('auto-applies inferred multi-currency only with consistent same-day/same-account rate evidence', async () => {
		const account = await seedAccount(testDb.db, { code: '1111', currency: 'USD' });
		await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-15T00:00:00Z'),
			total_cents: 500,
			receipt_currency: 'MXN',
			receipt_total_cents: 9000,
			exchange_rate_thousandths: 18000
		});
		const target = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-15T03:00:00Z'),
			total_cents: 1000,
			counterparty: 'Mexico Merchant'
		});
		const noEvidence = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-02-15T00:00:00Z'),
			total_cents: 1000,
			counterparty: 'Other Day'
		});
		const lowConfidence = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-15T04:00:00Z'),
			total_cents: 2000,
			counterparty: 'Low Confidence'
		});
		await enqueueAndClaim(target.id!);
		await enqueueAndClaim(noEvidence.id!);
		await enqueueAndClaim(lowConfidence.id!);

		aiService.requestStructured.mockResolvedValue(
			toolResponse([
				{
					...emptyResult(target.id!),
					multi_currency_suggestion: {
						receipt_currency: 'mxn',
						exchange_rate_thousandths: 18000,
						receipt_total_cents: 18000,
						confidence: 0.92,
						rationale: 'Same-day rate'
					}
				},
				{
					...emptyResult(noEvidence.id!),
					multi_currency_suggestion: {
						receipt_currency: 'MXN',
						exchange_rate_thousandths: 18000,
						receipt_total_cents: 18000,
						confidence: 0.95,
						rationale: 'Should be ignored without evidence'
					}
				},
				{
					...emptyResult(lowConfidence.id!),
					multi_currency_suggestion: {
						receipt_currency: 'MXN',
						exchange_rate_thousandths: 18000,
						receipt_total_cents: 36000,
						confidence: 0.8,
						rationale: 'Needs review'
					}
				}
			])
		);

		const result = await service.processNextBatch(20);
		expect(result).toEqual({ processed: 3, failed: 0, claimed: 3 });

		const appliedTx = await txRepo.findById(target.id!);
		expect(appliedTx).toMatchObject({
			receipt_currency: 'MXN',
			receipt_total_cents: 18000,
			exchange_rate_thousandths: 18000
		});
		expect(appliedTx!.lines[0].amount_cents).toBe(18000);

		const storedApplied = JSON.parse((await analyses.findByTransactionId(target.id!))!.suggestions_json!);
		expect(storedApplied.suggestions[0]).toMatchObject({
			type: 'multi_currency',
			status: 'applied',
			estimated: true,
			receipt_currency: 'MXN'
		});

		const noEvidenceTx = await txRepo.findById(noEvidence.id!);
		expect(noEvidenceTx!.receipt_currency).toBeNull();
		expect(noEvidenceTx!.exchange_rate_thousandths).toBeNull();
		const storedNoEvidence = JSON.parse(
			(await analyses.findByTransactionId(noEvidence.id!))!.suggestions_json!
		);
		expect(storedNoEvidence.suggestions).toEqual([]);

		const lowTx = await txRepo.findById(lowConfidence.id!);
		expect(lowTx!.receipt_currency).toBeNull();
		const storedLow = JSON.parse((await analyses.findByTransactionId(lowConfidence.id!))!.suggestions_json!);
		expect(storedLow.suggestions[0]).toMatchObject({ type: 'multi_currency', status: 'pending' });
	});

	it('auto-links high-confidence fee suggestions to valid nearby candidates and keeps standalone/low confidence for review', async () => {
		const account = await seedAccount(testDb.db, { code: '1111' });
		const other = await seedAccount(testDb.db, { code: '2222' });
		const principal = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-04T00:00:00Z'),
			counterparty: 'Wise Transfer',
			total_cents: 10000
		});
		const fee = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-05T00:00:00Z'),
			counterparty: 'Wise Fee',
			total_cents: 450
		});
		const standalone = await seedTransaction(testDb.db, other.id!, {
			transaction_date: new Date('2025-01-05T00:00:00Z'),
			counterparty: 'Wise Fee Standalone',
			total_cents: 300
		});
		const invalidTargetFee = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-01-05T00:00:00Z'),
			counterparty: 'Wise Fee Invalid Target',
			total_cents: 200
		});
		await seedTransaction(testDb.db, other.id!, {
			transaction_date: new Date('2025-01-04T00:00:00Z'),
			counterparty: 'Wise Transfer Standalone',
			total_cents: 50000
		});
		await enqueueAndClaim(fee.id!);
		await enqueueAndClaim(standalone.id!);
		await enqueueAndClaim(invalidTargetFee.id!);

		aiService.requestStructured.mockResolvedValue(
			toolResponse([
				{
					...emptyResult(fee.id!),
					fee_suggestion: {
						is_fee: true,
						applies_to_transaction_id: principal.id!,
						confidence: 0.9,
						rationale: 'Nearby Wise transfer'
					}
				},
				{
					...emptyResult(standalone.id!),
					fee_suggestion: {
						is_fee: true,
						applies_to_transaction_id: null,
						confidence: 0.8,
						rationale: 'No related transfer'
					}
				},
				{
					...emptyResult(invalidTargetFee.id!),
					fee_suggestion: {
						is_fee: true,
						applies_to_transaction_id: 99999,
						confidence: 0.99,
						rationale: 'Invalid target'
					}
				}
			])
		);

		const result = await service.processNextBatch(20);
		expect(result.processed).toBe(3);

		const links = await new TransactionLinkRepository(testDb.db).findByTransactionId(fee.id!);
		expect(links).toHaveLength(1);
		expect(links[0]).toMatchObject({
			transaction_id: fee.id,
			related_transaction_id: principal.id,
			relationship: 'fee_for',
			source: 'ai'
		});
		const storedFee = JSON.parse((await analyses.findByTransactionId(fee.id!))!.suggestions_json!);
		expect(storedFee.suggestions[0]).toMatchObject({ type: 'fee_link', status: 'applied' });

		const storedStandalone = JSON.parse(
			(await analyses.findByTransactionId(standalone.id!))!.suggestions_json!
		);
		expect(storedStandalone.suggestions).toEqual([]);

		const invalid = await new TransactionLinkRepository(testDb.db).findByTransactionId(
			invalidTargetFee.id!
		);
		expect(invalid).toEqual([]);
		const storedInvalid = JSON.parse(
			(await analyses.findByTransactionId(invalidTargetFee.id!))!.suggestions_json!
		);
		expect(storedInvalid.suggestions).toEqual([]);
	});

	it('retries/schedules failures and flags omitted batch transactions', async () => {
		const account = await seedAccount(testDb.db, { code: '1111' });
		const tx1 = await seedTransaction(testDb.db, account.id!, {
			counterparty: 'One',
			total_cents: 100
		});
		const tx2 = await seedTransaction(testDb.db, account.id!, {
			counterparty: 'Two',
			total_cents: 200
		});
		await enqueueAndClaim(tx1.id!);
		const secondAnalysis = await analyses.enqueue(tx2.id!);

		aiService.requestStructured.mockResolvedValue(toolResponse([emptyResult(tx1.id!)]));
		const result = await service.processNextBatch(20);
		expect(result).toEqual({ processed: 1, failed: 1, claimed: 2 });
		expect((await analyses.findByTransactionId(tx1.id!))?.status).toBe('complete');
		const omitted = await analyses.findById(secondAnalysis.id);
		expect(omitted?.status).toBe('pending');
		expect(omitted?.attempts).toBe(1);
		expect(omitted?.error).toContain('omitted');
		expect(omitted?.next_attempt_at).toBeInstanceOf(Date);

		// Retry eventually reaches failed after max attempts.
		testDb.db.run(
			'UPDATE ai_transaction_analyses SET status = ?, processing_started_at = NULL, next_attempt_at = NULL, attempts = 3 WHERE id = ?',
			['pending', secondAnalysis.id]
		);
		aiService.requestStructured.mockRejectedValue(new Error('provider down'));
		const failedBatch = await service.processNextBatch(20);
		expect(failedBatch.failed).toBe(1);
		const finalState = await analyses.findById(secondAnalysis.id);
		expect(finalState?.status).toBe('failed');
		expect(finalState?.error).toBe('provider down');

		expect(await service.processNextBatch(20)).toEqual({ processed: 0, failed: 0, claimed: 0 });
	});

	it('lists reviews with transaction context and accepts/rejects individual suggestions', async () => {
		const account = await seedAccount(testDb.db, { code: '1111', currency: 'USD' });
		const categoryA = await seedCategory(testDb.db, { name: 'Food' });
		const categoryB = await seedCategory(testDb.db, { name: 'Travel' });
		const tag = await seedTag(testDb.db, { name: 'work' });
		const evidenceTx = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-03-01T00:00:00Z'),
			total_cents: 500,
			receipt_currency: 'MXN',
			receipt_total_cents: 9000,
			exchange_rate_thousandths: 18000
		});
		const principal = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-03-01T00:00:00Z'),
			counterparty: 'Wise Transfer',
			total_cents: 10000
		});
		const target = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-03-01T01:00:00Z'),
			counterparty: 'Wise Fee',
			total_cents: 1000,
			category_id: categoryA.id!
		});
		const analysis = await enqueueAndClaim(target.id!);
		const suggestions = {
			version: 1,
			model: 'm',
			suggestions: [
				{
					key: 'category:1:travel',
					type: 'category',
					line_id: target.lines[0].id,
					category_id: categoryB.id!,
					confidence: 0.6,
					rationale: 'r',
					status: 'pending'
				},
				{
					key: `tag:${tag.id}`,
					type: 'tag',
					tag_id: tag.id,
					confidence: 0.6,
					rationale: 'r',
					status: 'pending'
				},
				{
					key: 'new_tag:newtag',
					type: 'new_tag',
					name: 'newtag',
					confidence: 0.6,
					rationale: 'r',
					status: 'pending'
				},
				{
					key: 'multi_currency',
					type: 'multi_currency',
					receipt_currency: 'MXN',
					exchange_rate_thousandths: 18000,
					receipt_total_cents: 18000,
					estimated: true,
					confidence: 0.8,
					rationale: 'r',
					status: 'pending'
				},
				{
					key: `fee_link:${principal.id}`,
					type: 'fee_link',
					applies_to_transaction_id: principal.id!,
					confidence: 0.7,
					rationale: 'r',
					status: 'pending'
				},
				{
					key: 'fee_link:standalone',
					type: 'fee_link',
					applies_to_transaction_id: null,
					confidence: 0.7,
					rationale: 'r',
					status: 'pending'
				}
			]
		};
		await analyses.markComplete(analysis.id, JSON.stringify(suggestions), 'm');

		const reviews = await service.listReviews();
		expect(reviews).toHaveLength(1);
		expect(reviews[0]).toMatchObject({
			id: analysis.id,
			transactionId: target.id,
			status: 'complete',
			suggestions: { suggestions: expect.any(Array) },
			transaction: { id: target.id, counterparty: 'Wise Fee' }
		});

		const accepted = await service.acceptSuggestions(analysis.id, [
			'category:1:travel',
			`tag:${tag.id}`,
			'new_tag:newtag',
			'multi_currency',
			`fee_link:${principal.id}`
		]);
		const stored = accepted.suggestions!.suggestions;
		expect(stored.filter((s) => s.status === 'applied')).toHaveLength(5);
		expect(stored.find((s) => s.key === 'fee_link:standalone')).toBeUndefined();

		const full = await txRepo.findById(target.id!);
		expect(full!.lines[0].category_id).toBe(categoryB.id);
		expect(full!.tags?.map((t) => t.name)).toEqual(expect.arrayContaining(['work', 'newtag']));
		expect(full).toMatchObject({
			receipt_currency: 'MXN',
			receipt_total_cents: 18000,
			exchange_rate_thousandths: 18000
		});
		await expect(new TagRepository(testDb.db).findById(tag.id)).resolves.toMatchObject({
			name: 'work'
		});
		const links = await new TransactionLinkRepository(testDb.db).findByTransactionId(target.id!);
		expect(links).toHaveLength(1);
		expect(links[0].related_transaction_id).toBe(principal.id);

		const legacyStandalone = await analyses.findById(analysis.id);
		const legacyStored = JSON.parse(legacyStandalone!.suggestions_json!);
		expect(
			legacyStored.suggestions.find((s: any) => s.key === 'fee_link:standalone')?.status
		).toBe('pending');

		// Apply/reject all paths.
		const second = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-03-02T00:00:00Z'),
			counterparty: 'Second',
			total_cents: 100
		});
		const analysis2 = await enqueueAndClaim(second.id!);
		const suggestions2 = {
			version: 1,
			model: 'm',
			suggestions: [
				{
					key: `tag:${tag.id}`,
					type: 'tag',
					tag_id: tag.id,
					confidence: 0.5,
					rationale: 'r',
					status: 'pending'
				},
				{
					key: `tag:${tag.id}:extra`,
					type: 'tag',
					tag_id: tag.id,
					confidence: 0.5,
					rationale: 'r',
					status: 'pending'
				}
			]
		};
		await analyses.markComplete(analysis2.id, JSON.stringify(suggestions2), 'm');
		const allRejected = await service.rejectSuggestions(analysis2.id, [], true);
		expect(allRejected.suggestions!.suggestions.every((s) => s.status === 'rejected')).toBe(true);

		const third = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-03-03T00:00:00Z'),
			counterparty: 'Third',
			total_cents: 100
		});
		const analysis3 = await enqueueAndClaim(third.id!);
		await analyses.markComplete(analysis3.id, JSON.stringify(suggestions2), 'm');
		const allApplied = await service.acceptSuggestions(analysis3.id, [], true);
		expect(allApplied.suggestions!.suggestions.every((s) => s.status === 'applied')).toBe(true);

		expect(evidenceTx.id).toBeDefined();
	});

	it('handles review errors and missing evidence/categories/links', async () => {
		expect(await service.listReviews()).toEqual([]);
		await expect(service.acceptSuggestions(99999, ['x'])).rejects.toMatchObject({ status: 404 });
		await expect(service.rejectSuggestions(99999, ['x'])).rejects.toMatchObject({ status: 404 });

		const account = await seedAccount(testDb.db, { code: '1111' });
		const tx = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-04-01T00:00:00Z'),
			counterparty: 'Test',
			total_cents: 100
		});
		const analysis = await enqueueAndClaim(tx.id!);
		// Pending analysis without suggestions.
		await expect(service.acceptSuggestions(analysis.id, ['x'])).rejects.toThrow('no suggestions');
		await expect(service.acceptSuggestions(analysis.id, [], true)).rejects.toThrow('no suggestions');
		await expect(service.rejectSuggestions(analysis.id, ['x'])).rejects.toThrow('no suggestions');
		await expect(service.rejectSuggestions(analysis.id, [], true)).rejects.toThrow('no suggestions');

		const badSuggestions = {
			version: 1,
			model: 'm',
			suggestions: [
				{
					key: 'category:999:999',
					type: 'category',
					line_id: 999,
					category_id: 999,
					confidence: 0.5,
					rationale: 'r',
					status: 'pending'
				},
				{ key: 'tag:999', type: 'tag', tag_id: 999, confidence: 0.5, rationale: 'r', status: 'pending' },
				{
					key: 'multi_currency',
					type: 'multi_currency',
					receipt_currency: 'MXN',
					exchange_rate_thousandths: 18000,
					receipt_total_cents: 1800,
					estimated: true,
					confidence: 0.5,
					rationale: 'r',
					status: 'pending'
				},
				{
					key: 'fee_link:standalone',
					type: 'fee_link',
					applies_to_transaction_id: null,
					confidence: 0.5,
					rationale: 'r',
					status: 'pending'
				}
			]
		};
		await analyses.markComplete(analysis.id, JSON.stringify(badSuggestions), 'm');
		await expect(service.acceptSuggestions(analysis.id, [])).rejects.toThrow('Select at least one');
		await expect(service.acceptSuggestions(analysis.id, ['missing'])).rejects.toThrow('not found');
		await expect(service.acceptSuggestions(analysis.id, ['category:999:999'])).rejects.toThrow(
			'Category or line'
		);
		await expect(service.acceptSuggestions(analysis.id, ['tag:999'])).rejects.toThrow('Tag no longer exists');
		await expect(service.acceptSuggestions(analysis.id, ['multi_currency'])).rejects.toThrow(
			'Same-day exchange-rate evidence'
		);
		await expect(
			service.acceptSuggestions(analysis.id, ['fee_link:standalone'])
		).resolves.toMatchObject({ id: analysis.id });
		const rawStandalone = JSON.parse(
			(await analyses.findById(analysis.id))!.suggestions_json!
		);
		expect(
			rawStandalone.suggestions.find((suggestion: any) => suggestion.key === 'fee_link:standalone')
				?.status
		).toBe('applied');
		await expect(service.rejectSuggestions(analysis.id, [])).rejects.toThrow('Select at least one');
		await expect(service.rejectSuggestions(analysis.id, ['missing'])).rejects.toThrow('not found');

		// Already applied key is skipped.
		testDb.db.run(
			"UPDATE ai_transaction_analyses SET suggestions_json = ? WHERE id = ?",
			[
				JSON.stringify({
					version: 1,
					model: 'm',
					suggestions: [
						{ key: 'x', type: 'tag', tag_id: 1, confidence: 0.5, rationale: 'r', status: 'applied' }
					]
				}),
				analysis.id
			]
		);
		await expect(service.acceptSuggestions(analysis.id, ['x'])).resolves.toMatchObject({ id: analysis.id });
	});

	it('kicks the in-process worker to process queue rows', async () => {
		const account = await seedAccount(testDb.db, { code: '1111' });
		const tx = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-05-01T00:00:00Z'),
			counterparty: 'Worker Test',
			total_cents: 100
		});
		await analyses.enqueue(tx.id!);
		aiService.requestStructured.mockResolvedValue(toolResponse([emptyResult(tx.id!)]));
		kickEnrichmentWorker(testDb.db, { aiService: aiService as any });
		await vi.waitFor(async () => {
			expect((await analyses.findByTransactionId(tx.id!))?.status).toBe('complete');
		});
		expect(aiService.requestStructured).toHaveBeenCalled();
	});

	it('skips invalid/existing suggestion targets and malformed stored suggestions', async () => {
		const account = await seedAccount(testDb.db, { code: '5555' });
		const tag = await seedTag(testDb.db, { name: 'existing-tag' });
		const category = await seedCategory(testDb.db, { name: 'Existing Category' });
		const tx = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-06-01T00:00:00Z'),
			counterparty: 'Merchant',
			total_cents: 100
		});
		await txRepo.addTag(tx.id!, tag.id);
		const analysis = await enqueueAndClaim(tx.id!);
		aiService.requestStructured.mockResolvedValue(
			toolResponse([
				{
					transaction_id: tx.id!,
					category_suggestions: [
						{ line_id: 99999, category_id: category.id!, confidence: 0.9, rationale: 'bad line' },
						{ line_id: tx.lines[0].id, category_id: 99999, confidence: 0.9, rationale: 'bad cat' }
					],
					tag_suggestions: [
						{ tag_id: 99999, confidence: 0.9, rationale: 'missing' },
						{ tag_id: tag.id, confidence: 0.9, rationale: 'already there' }
					],
					new_tag_suggestions: [{ name: 'EXISTING-TAG', confidence: 0.9, rationale: 'exists' }],
					multi_currency_suggestion: null,
					fee_suggestion: { is_fee: false, applies_to_transaction_id: null, confidence: 0.9, rationale: 'not fee' }
				}
			])
		);
		const result = await service.processNextBatch(20);
		expect(result).toEqual({ processed: 1, failed: 0, claimed: 1 });
		const stored = JSON.parse((await analyses.findByTransactionId(tx.id!))!.suggestions_json!);
		expect(stored.suggestions).toEqual([]);

		// Malformed stored JSON and non-suggestion objects are treated as no suggestions.
		testDb.db.run('UPDATE ai_transaction_analyses SET suggestions_json = ? WHERE id = ?', [
			'not json',
			analysis.id
		]);
		await expect(service.acceptSuggestions(analysis.id, ['x'])).rejects.toThrow('no suggestions');
		expect((await service.listReviews()).find((r) => r.id === analysis.id)?.suggestions).toBeNull();
		testDb.db.run('UPDATE ai_transaction_analyses SET suggestions_json = ? WHERE id = ?', [
			'{}',
			analysis.id
		]);
		await expect(service.rejectSuggestions(analysis.id, ['x'])).rejects.toThrow('no suggestions');
	});

	it('handles analyses whose transactions no longer exist', async () => {
		const account = await seedAccount(testDb.db, { code: '6666' });
		const tx = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-06-02T00:00:00Z'),
			counterparty: 'Orphan',
			total_cents: 100
		});
		await analyses.enqueue(tx.id!);
		testDb.db.exec('PRAGMA foreign_keys = OFF');
		testDb.db.run('DELETE FROM transactions WHERE id = ?', [tx.id]);
		testDb.db.exec('PRAGMA foreign_keys = ON');
		const result = await service.processNextBatch(20);
		expect(result).toEqual({ processed: 0, failed: 1, claimed: 1 });
		expect(aiService.requestStructured).not.toHaveBeenCalled();
		const orphanAnalysis = await analyses.findByTransactionId(tx.id!);
		expect(orphanAnalysis?.status).toBe('pending');
		expect(orphanAnalysis?.error).toBe('Transaction not found');
	});

	it('handles a mix of existing and deleted claimed transactions', async () => {
		const account = await seedAccount(testDb.db, { code: '6777' });
		const valid = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-06-03T00:00:00Z'),
			counterparty: 'Valid',
			total_cents: 100
		});
		const deleted = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-06-03T00:00:00Z'),
			counterparty: 'Deleted',
			total_cents: 200
		});
		await enqueueAndClaim(valid.id!);
		await enqueueAndClaim(deleted.id!);
		testDb.db.exec('PRAGMA foreign_keys = OFF');
		testDb.db.run('DELETE FROM transactions WHERE id = ?', [deleted.id]);
		testDb.db.exec('PRAGMA foreign_keys = ON');
		aiService.requestStructured.mockResolvedValue(toolResponse([emptyResult(valid.id!)]));
		const result = await service.processNextBatch(20);
		expect(result).toEqual({ processed: 1, failed: 1, claimed: 2 });
	});

	it('records a failure when suggestion application throws', async () => {
		const account = await seedAccount(testDb.db, { code: '6888' });
		const category = await seedCategory(testDb.db, { name: 'Trigger Test' });
		const tx = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-06-04T00:00:00Z'),
			counterparty: 'Trigger Merchant',
			total_cents: 100
		});
		await enqueueAndClaim(tx.id!);
		testDb.db.exec(`
			CREATE TRIGGER fail_category_update
			BEFORE UPDATE OF category_id ON transaction_lines
			WHEN NEW.category_id IS NOT NULL
			BEGIN
				SELECT RAISE(ABORT, 'boom');
			END;
		`);
		aiService.requestStructured.mockResolvedValue(
			toolResponse([
				{
					...emptyResult(tx.id!),
					category_suggestions: [
						{
							line_id: tx.lines[0].id,
							category_id: category.id!,
							confidence: 0.9,
							rationale: 'High confidence'
						}
					]
				}
			])
		);
		const result = await service.processNextBatch(20);
		expect(result).toEqual({ processed: 0, failed: 1, claimed: 1 });
		const failed = await analyses.findByTransactionId(tx.id!);
		expect(failed?.error).toContain('boom');
		expect(failed?.status).toBe('pending');
	});

	it('rejects invalid reviewed multi-currency and fee-link suggestions', async () => {
		const account = await seedAccount(testDb.db, { code: '6999' });
		await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-07-01T00:00:00Z'),
			total_cents: 500,
			receipt_currency: 'MXN',
			receipt_total_cents: 9000,
			exchange_rate_thousandths: 18000
		});
		const tx = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-07-01T02:00:00Z'),
			counterparty: 'Review Merchant',
			total_cents: 1000
		});
		const analysis = await enqueueAndClaim(tx.id!);
		await analyses.markComplete(
			analysis.id,
			JSON.stringify({
				version: 1,
				model: 'm',
				suggestions: [
					{
						key: 'multi_currency',
						type: 'multi_currency',
						receipt_currency: 'MXN',
						exchange_rate_thousandths: 18000,
						receipt_total_cents: 12345,
						estimated: true,
						confidence: 0.8,
						rationale: 'r',
						status: 'pending'
					},
					{
						key: 'fee_link:88888',
						type: 'fee_link',
						applies_to_transaction_id: 88888,
						confidence: 0.7,
						rationale: 'r',
						status: 'pending'
					}
				]
			}),
			'm'
		);
		await expect(service.acceptSuggestions(analysis.id, ['multi_currency'])).rejects.toThrow(
			'does not match total/rate calculation'
		);
		await expect(service.acceptSuggestions(analysis.id, ['fee_link:88888'])).rejects.toThrow(
			'not in the provided nearby candidate set'
		);
	});

	it('kicks the worker again when a run is requested mid-flight', async () => {
		const account = await seedAccount(testDb.db, { code: '7001' });
		const tx = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-07-02T00:00:00Z'),
			counterparty: 'Worker Rerun',
			total_cents: 100
		});
		await analyses.enqueue(tx.id!);
		let resolveCall!: (value: any) => void;
		aiService.requestStructured.mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveCall = resolve;
				})
		);
		kickEnrichmentWorker(testDb.db, { aiService: aiService as any });
		kickEnrichmentWorker(testDb.db, { aiService: aiService as any });
		await vi.waitFor(() => expect(resolveCall).toBeDefined());
		resolveCall(toolResponse([emptyResult(tx.id!)]));
		await vi.waitFor(async () => {
			expect((await analyses.findByTransactionId(tx.id!))?.status).toBe('complete');
		});
	});

	it('processes through the real AiService structured tool-call path', async () => {
		const { AiSettingsRepository } = await import('../../src/lib/server/repositories/ai-settings');
		await new AiSettingsRepository(testDb.db).update({
			enabled: true,
			base_url: 'https://ollama.com/v1',
			model: 'deepseek-v4.1-flash:1214'
		});
		const account = await seedAccount(testDb.db, { code: '7100' });
		const tx = await seedTransaction(testDb.db, account.id!, {
			transaction_date: new Date('2025-08-01T00:00:00Z'),
			counterparty: 'Real AI Test',
			total_cents: 100
		});
		await analyses.enqueue(tx.id!);
		const response = {
			model: 'deepseek-v4.1-flash:1214',
			choices: [
				{
					message: {
						role: 'assistant',
						content: null,
						tool_calls: [
							{
								id: 'call_1',
								type: 'function',
								function: {
									name: 'submit_transaction_enrichment',
									arguments: JSON.stringify({
										results: [
											{
												...emptyResult(tx.id!),
												multi_currency_suggestion: {
													receipt_currency: 'mxn',
													exchange_rate_thousandths: 18000,
													receipt_total_cents: 1800,
													confidence: 0.9,
													rationale: 'schema test'
												}
											}
										]
									})
								}
							}
						]
					}
				}
			]
		};
		const fetchMock = vi.fn().mockImplementation(async () =>
			new Response(JSON.stringify(response), {
				status: 200,
				headers: { 'Content-Type': 'application/json' }
			})
		);
		vi.stubGlobal('fetch', fetchMock);
		const realService = new EnrichmentService(testDb.db);
		const result = await realService.processNextBatch(20);
		expect(result).toEqual({ processed: 1, failed: 0, claimed: 1 });
		expect(fetchMock).toHaveBeenCalledTimes(1);
		// No same-day evidence exists, so the transformed multi-currency suggestion is ignored.
		const stored = JSON.parse((await analyses.findByTransactionId(tx.id!))!.suggestions_json!);
		expect(stored.suggestions).toEqual([]);
	});

	it('surfaces ReviewError class details', () => {
		const error = new ReviewError('bad', 400, 'CODE');
		expect(error).toMatchObject({ message: 'bad', status: 400, code: 'CODE', name: 'ReviewError' });
	});
});
