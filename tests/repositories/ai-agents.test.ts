import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ReceiptRepository } from '../../src/lib/server/repositories/receipts';
import { AiTransactionAnalysisRepository } from '../../src/lib/server/repositories/ai-analyses';
import { TransactionLinkRepository } from '../../src/lib/server/repositories/transaction-links';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { seedAccount, seedTransaction } from '../helpers/seed';

describe('ReceiptRepository', () => {
	let testDb: TestDatabase;
	let repo: ReceiptRepository;

	beforeEach(() => {
		testDb = createTestDb();
		repo = new ReceiptRepository(testDb.db);
	});

	afterEach(() => {
		testDb.close();
	});

	it('creates, lists, updates, and deletes receipts', async () => {
		const first = await repo.create({
			filename: 'receipt.png',
			file_path: '/tmp/receipt-1.png',
			mime_type: 'image/png',
			file_size: 100
		});
		expect(first).toMatchObject({
			filename: 'receipt.png',
			status: 'uploaded',
			extracted_json: null,
			matches_json: null,
			matched_transaction_id: null,
			error: null
		});
		expect(first.created_at).toBeInstanceOf(Date);

		const second = await repo.create({
			filename: 'receipt2.jpg',
			file_path: '/tmp/receipt-2.jpg',
			mime_type: 'image/jpeg',
			file_size: 200,
			status: 'failed',
			error: 'bad image'
		});
		expect((await repo.findById(first.id))?.filename).toBe('receipt.png');
		expect(await repo.findById(99999)).toBeNull();
		expect((await repo.findAll()).map((r) => r.id)).toEqual([second.id, first.id]);
		expect((await repo.findAll({ status: 'failed' })).map((r) => r.id)).toEqual([second.id]);
		expect((await repo.findAll({ limit: 1 })).map((r) => r.id)).toEqual([second.id]);

		const updated = await repo.update(first.id, {
			status: 'analyzed',
			extracted_json: '{"merchant":"Test"}',
			matches_json: '[]',
			matched_transaction_id: null,
			error: null
		});
		expect(updated).toMatchObject({
			status: 'analyzed',
			extracted_json: '{"merchant":"Test"}',
			matches_json: '[]'
		});
		expect(await repo.countByFilePath('/tmp/receipt-1.png')).toBe(1);
		expect(await repo.countByFilePath('/tmp/other.png')).toBe(0);

		expect(await repo.update(99999, { status: 'failed' })).toBeNull();
		expect(await repo.delete(first.id)).toBe(true);
		expect(await repo.delete(first.id)).toBe(false);

		// Receipt items support updates and cascade on receipt deletion.
		const withItems = await repo.create({
			filename: 'bundle.pdf',
			file_path: '/tmp/bundle.pdf',
			mime_type: 'application/pdf',
			file_size: 300
		});
		const items = await repo.createItems(withItems.id, [
			{ extracted_json: '{}', matches_json: '[]' },
			{ extracted_json: null, matches_json: null, status: 'confirmed' }
		]);
		expect(items).toHaveLength(2);
		expect(await repo.findItems(withItems.id)).toHaveLength(2);
		expect(await repo.findItem(withItems.id, items[0].id)).toMatchObject({ id: items[0].id });
		expect(await repo.findItem(withItems.id, 99999)).toBeNull();
		const updatedItem = await repo.updateItem(items[0].id, {
			matches_json: '[{"score":1}]',
			status: 'confirmed',
			matched_transaction_id: null
		});
		expect(updatedItem).toMatchObject({
			matches_json: '[{"score":1}]',
			status: 'confirmed',
			matched_transaction_id: null
		});
		expect(await repo.updateItem(99999, { status: 'pending' })).toBeNull();
		expect(await repo.deleteItems(withItems.id)).toBe(2);
		expect(await repo.findItems(withItems.id)).toEqual([]);
	});
});

describe('AiTransactionAnalysisRepository', () => {
	let testDb: TestDatabase;
	let repo: AiTransactionAnalysisRepository;
	let transactionId: number;

	beforeEach(async () => {
		testDb = createTestDb();
		repo = new AiTransactionAnalysisRepository(testDb.db);
		const account = await seedAccount(testDb.db);
		transactionId = (await seedTransaction(testDb.db, account.id!)).id!;
	});

	afterEach(() => {
		testDb.close();
	});

	it('enqueues idempotently and finds analyses', async () => {
		const first = await repo.enqueue(transactionId);
		expect(first).toMatchObject({
			transaction_id: transactionId,
			status: 'pending',
			attempts: 0,
			suggestions_json: null,
			processing_started_at: null,
			next_attempt_at: null,
			approved_at: null
		});
		const second = await repo.enqueue(transactionId);
		expect(second.id).toBe(first.id);
		expect(await repo.findById(first.id)).toMatchObject({ id: first.id });
		expect(await repo.findByTransactionId(transactionId)).toMatchObject({ id: first.id });
		expect(await repo.findById(99999)).toBeNull();
		expect(await repo.findByTransactionId(99999)).toBeNull();
		expect(await repo.findAll({ status: 'pending' })).toHaveLength(1);
	});

	it('approves analyses and filters unapproved queue rows', async () => {
		const first = await repo.enqueue(transactionId);
		const account = await seedAccount(testDb.db, { code: '2001' });
		const secondTx = (await seedTransaction(testDb.db, account.id!)).id!;
		const second = await repo.enqueue(secondTx);

		expect(await repo.approve(99999)).toBeNull();
		const approvedFirst = await repo.approve(first.id);
		expect(approvedFirst?.approved_at).toBeInstanceOf(Date);
		expect((await repo.findAll({ unapprovedOnly: true })).map((a) => a.id)).toEqual([second.id]);
		expect((await repo.findAll()).map((a) => a.id)).toEqual(
			expect.arrayContaining([first.id, second.id])
		);

		expect(await repo.approveAll()).toBe(1);
		expect(await repo.findAll({ unapprovedOnly: true })).toEqual([]);
		expect(await repo.approveAll()).toBe(0);
		expect((await repo.findById(second.id))?.approved_at).toBeInstanceOf(Date);
	});

	it('claims pending rows, recovers stale processing rows, and respects retry times', async () => {
		const analysis = await repo.enqueue(transactionId);
		const claimed = await repo.claimPending(20, 300);
		expect(claimed).toHaveLength(1);
		expect(claimed[0]).toMatchObject({ id: analysis.id, status: 'processing', attempts: 1 });
		expect(claimed[0].processing_started_at).toBeInstanceOf(Date);
		expect(await repo.claimPending(20, 300)).toEqual([]);

		// Make the processing row stale, then claim again -> recovered and re-claimed.
		testDb.db.run(
			'UPDATE ai_transaction_analyses SET processing_started_at = unixepoch() - 600 WHERE id = ?',
			[analysis.id]
		);
		const reclaimed = await repo.claimPending(20, 300);
		expect(reclaimed).toHaveLength(1);
		expect(reclaimed[0].attempts).toBe(2);
	});

	it('tracks complete, retry, failed, suggestions, and status counts', async () => {
		const analysis = await repo.enqueue(transactionId);
		const retry = await repo.markFailed(analysis.id, 'temporary error', 'model-x', 60);
		expect(retry).toMatchObject({ status: 'pending', error: 'temporary error', model: 'model-x' });
		expect(retry?.next_attempt_at).toBeInstanceOf(Date);
		expect(await repo.claimPending(20)).toEqual([]);

		testDb.db.run('UPDATE ai_transaction_analyses SET next_attempt_at = NULL WHERE id = ?', [analysis.id]);
		const completed = await repo.markComplete(analysis.id, '{"suggestions":[]}', 'model-x');
		expect(completed).toMatchObject({
			status: 'complete',
			suggestions_json: '{"suggestions":[]}',
			error: null
		});
		const updated = await repo.updateSuggestions(analysis.id, '{"suggestions":[1]}');
		expect(updated?.suggestions_json).toBe('{"suggestions":[1]}');
		expect(await repo.updateSuggestions(99999, '{}')).toBeNull();

		const failed = await repo.markFailed(analysis.id, 'permanent error', 'model-x', null);
		expect(failed).toMatchObject({ status: 'failed', error: 'permanent error' });
		expect(await repo.markComplete(99999, null, 'm')).toBeNull();
		expect(await repo.markFailed(99999, 'x', null, 10)).toBeNull();
		expect(await repo.markFailed(99999, 'x', null, null)).toBeNull();

		const account = await seedAccount(testDb.db, { code: '2000' });
		const secondTx = (await seedTransaction(testDb.db, account.id!)).id!;
		const thirdTx = (await seedTransaction(testDb.db, account.id!)).id!;
		await repo.enqueue(secondTx);
		await repo.enqueue(thirdTx);
		await repo.claimPending(1);
		expect(await repo.countByStatus()).toEqual({ pending: 1, processing: 1, complete: 0, failed: 1 });
	});
});

describe('TransactionLinkRepository', () => {
	let testDb: TestDatabase;
	let repo: TransactionLinkRepository;
	let tx1: number;
	let tx2: number;
	let tx3: number;

	beforeEach(async () => {
		testDb = createTestDb();
		repo = new TransactionLinkRepository(testDb.db);
		const account = await seedAccount(testDb.db);
		tx1 = (await seedTransaction(testDb.db, account.id!)).id!;
		tx2 = (await seedTransaction(testDb.db, account.id!)).id!;
		tx3 = (await seedTransaction(testDb.db, account.id!)).id!;
	});

	afterEach(() => {
		testDb.close();
	});

	it('creates idempotent links and finds them from both sides', async () => {
		const link = await repo.create({
			transaction_id: tx1,
			related_transaction_id: tx2,
			relationship: 'fee_for'
		});
		expect(link).toMatchObject({
			transaction_id: tx1,
			related_transaction_id: tx2,
			relationship: 'fee_for',
			source: 'ai'
		});
		const again = await repo.create({
			transaction_id: tx1,
			related_transaction_id: tx2,
			relationship: 'fee_for',
			source: 'manual'
		});
		expect(again.id).toBe(link.id);
		expect(again.source).toBe('ai');

		expect(await repo.findById(link.id)).toMatchObject({ id: link.id });
		expect(await repo.findById(99999)).toBeNull();
		expect(await repo.findByTransactionId(tx1)).toHaveLength(1);
		expect(await repo.findByTransactionId(tx2)).toHaveLength(1);
		expect(await repo.findByTransactionId(tx3)).toEqual([]);
		expect(await repo.findByTransactionAndRelated(tx1, tx2)).toHaveLength(1);
		expect(await repo.findByTransactionAndRelated(tx1, tx3)).toEqual([]);

		expect(await repo.delete(link.id)).toBe(true);
		expect(await repo.delete(link.id)).toBe(false);
	});
});
