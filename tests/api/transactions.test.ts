import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	GET as listTransactions,
	POST as createTransaction
} from '../../src/routes/api/transactions/+server';
import {
	DELETE as deleteTransaction,
	GET as getTransaction,
	PATCH as patchTransaction
} from '../../src/routes/api/transactions/[id]/+server';
import { GET as getTransactionAttachments } from '../../src/routes/api/transactions/[id]/attachments/+server';
import { PUT as putTransactionTags } from '../../src/routes/api/transactions/[id]/tags/+server';
import { AttachmentRepository } from '../../src/lib/server/repositories/attachments';
import { TransactionRepository } from '../../src/lib/server/repositories/transactions';
import { callHandler, readJson } from '../helpers/api';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { seedAccount, seedCategory, seedTag, seedTransaction } from '../helpers/seed';

describe('transactions API', () => {
	let testDb: TestDatabase;
	let accountId: number;
	let categoryId: number;

	beforeEach(async () => {
		testDb = createTestDb();
		accountId = (await seedAccount(testDb.db, { code: '1000', name: 'Cash' })).id!;
		categoryId = (await seedCategory(testDb.db, { name: 'Food' })).id!;
	});

	afterEach(() => {
		testDb.close();
	});

	it('creates a transaction with lines and reads it back', async () => {
		const createResponse = await callHandler({
			handler: createTransaction,
			db: testDb.db,
			method: 'POST',
			body: {
				transaction_date: '2025-01-15T00:00:00.000Z',
				account_id: accountId,
				total_cents: 1500,
				counterparty: 'Restaurant',
				reference: 'REF-1',
				memo: 'Dinner',
				status: 'posted',
				lines: [
					{ amount_cents: 1000, category_id: categoryId, description: 'Food' },
					{ amount_cents: 500, description: 'Tip' }
				]
			}
		});
		expect(createResponse.status).toBe(201);
		const created = await readJson(createResponse);
		expect(created.data).toMatchObject({
			account_id: accountId,
			total_cents: 1500,
			counterparty: 'Restaurant',
			reference: 'REF-1',
			memo: 'Dinner',
			status: 'posted'
		});
		expect(created.data.lines).toHaveLength(2);
		expect(created.data.lines[0].category_id).toBe(categoryId);

		const getResponse = await callHandler({
			handler: getTransaction,
			db: testDb.db,
			params: { id: String(created.data.id) }
		});
		expect(getResponse.status).toBe(200);
		const fetched = await readJson(getResponse);
		expect(fetched.data.lines).toHaveLength(2);
		expect(fetched.data.tags).toEqual([]);
	});

	it('creates multi-currency transactions', async () => {
		const response = await callHandler({
			handler: createTransaction,
			db: testDb.db,
			method: 'POST',
			body: {
				transaction_date: '2025-01-20T00:00:00.000Z',
				account_id: accountId,
				total_cents: 55,
				receipt_currency: 'MXN',
				receipt_total_cents: 1000,
				exchange_rate_thousandths: 55,
				lines: [
					{
						amount_cents: 1000,
						category_id: categoryId,
						original_amount_cents: 1000,
						original_currency: 'MXN',
						exchange_rate_thousandths: 55
					}
				]
			}
		});
		expect(response.status).toBe(201);
		const body = await readJson(response);
		expect(body.data).toMatchObject({
			total_cents: 55,
			receipt_currency: 'MXN',
			receipt_total_cents: 1000,
			exchange_rate_thousandths: 55
		});
		expect(body.data.lines[0]).toMatchObject({
			original_amount_cents: 1000,
			original_currency: 'MXN',
			exchange_rate_thousandths: 55
		});
	});

	it('validates create payloads and handles database failures', async () => {
		const mismatch = await callHandler({
			handler: createTransaction,
			db: testDb.db,
			method: 'POST',
			body: {
				transaction_date: '2025-01-15',
				account_id: accountId,
				total_cents: 1000,
				lines: [{ amount_cents: 500 }]
			}
		});
		expect(mismatch.status).toBe(400);
		expect((await readJson(mismatch)).error.message).toBe('Validation failed');

		const badAccount = await callHandler({
			handler: createTransaction,
			db: testDb.db,
			method: 'POST',
			body: {
				transaction_date: '2025-01-15',
				account_id: 99999,
				total_cents: 500,
				lines: [{ amount_cents: 500 }]
			}
		});
		expect(badAccount.status).toBe(500);
		expect((await readJson(badAccount)).error.message).toBe('Failed to create transaction');

		const malformed = await callHandler({
			handler: createTransaction,
			db: testDb.db,
			method: 'POST',
			request: new Request('http://localhost/api/transactions', {
				method: 'POST',
				body: 'not json'
			})
		});
		expect(malformed.status).toBe(500);
	});

	it('lists and filters transactions', async () => {
		const tx1 = await seedTransaction(testDb.db, accountId, {
			transaction_date: new Date('2025-01-10T00:00:00Z'),
			status: 'posted',
			reference: 'REF-1',
			total_cents: 1000
		});
		const tx2 = await seedTransaction(testDb.db, accountId, {
			transaction_date: new Date('2025-02-10T00:00:00Z'),
			status: 'draft',
			reference: 'REF-2',
			total_cents: 500
		});
		const tx3 = await seedTransaction(testDb.db, accountId, {
			transaction_date: new Date('2025-03-10T00:00:00Z'),
			status: 'posted',
			reference: 'REF-3',
			total_cents: 300,
			category_id: categoryId
		});

		const listResponse = await callHandler({
			handler: listTransactions,
			db: testDb.db,
			url: 'http://localhost/api/transactions?status=posted&page=1&limit=1'
		});
		expect(listResponse.status).toBe(200);
		const list = await readJson(listResponse);
		expect(list.data).toHaveLength(1);
		expect(list.data[0].status).toBe('posted');
		expect(list.meta).toEqual({ total: 2, page: 1, limit: 1, pages: 2 });

		const withFilterExpr = await callHandler({
			handler: listTransactions,
			db: testDb.db,
			url: `http://localhost/api/transactions?filter_expr=${encodeURIComponent(
				JSON.stringify({ type: 'filter', field: 'category', value: 'Food' })
			)}&line_level_filter=true`
		});
		expect(withFilterExpr.status).toBe(200);
		const filtered = await readJson(withFilterExpr);
		expect(filtered.data).toHaveLength(1);
		expect(filtered.meta).toMatchObject({ total: 1, sum: 300 });
		expect(filtered.data[0].id).toBe(tx3.id);

		const invalid = await callHandler({
			handler: listTransactions,
			db: testDb.db,
			url: 'http://localhost/api/transactions?status=invalid'
		});
		expect(invalid.status).toBe(400);
		expect((await readJson(invalid)).error.message).toBe('Invalid query parameters');

		const failure = await callHandler({ handler: listTransactions, db: null });
		expect(failure.status).toBe(500);
		expect((await readJson(failure)).error.message).toBe('Failed to fetch transactions');
		expect(tx1.id).not.toBe(tx2.id);
	});

	it('gets, updates, and deletes transactions with validation and error handling', async () => {
		const tx = await seedTransaction(testDb.db, accountId, { total_cents: 1000, memo: 'Original' });

		const getResponse = await callHandler({
			handler: getTransaction,
			db: testDb.db,
			params: { id: String(tx.id) }
		});
		expect(getResponse.status).toBe(200);
		expect((await readJson(getResponse)).data.memo).toBe('Original');

		const getInvalid = await callHandler({
			handler: getTransaction,
			db: testDb.db,
			params: { id: 'abc' }
		});
		expect(getInvalid.status).toBe(400);
		const getMissing = await callHandler({
			handler: getTransaction,
			db: testDb.db,
			params: { id: '99999' }
		});
		expect(getMissing.status).toBe(404);

		const patchMetadata = await callHandler({
			handler: patchTransaction,
			db: testDb.db,
			params: { id: String(tx.id) },
			method: 'PATCH',
			body: { memo: 'Updated' }
		});
		expect(patchMetadata.status).toBe(200);
		expect((await readJson(patchMetadata)).data.memo).toBe('Updated');

		const patchLines = await callHandler({
			handler: patchTransaction,
			db: testDb.db,
			params: { id: String(tx.id) },
			method: 'PATCH',
			body: {
				total_cents: 1200,
				lines: [{ amount_cents: 1200, category_id: categoryId }]
			}
		});
		expect(patchLines.status).toBe(200);
		const patched = await readJson(patchLines);
		expect(patched.data.total_cents).toBe(1200);
		expect(patched.data.lines).toHaveLength(1);
		expect(patched.data.lines[0].category_id).toBe(categoryId);

		const badTotal = await callHandler({
			handler: patchTransaction,
			db: testDb.db,
			params: { id: String(tx.id) },
			method: 'PATCH',
			body: { total_cents: 1200, lines: [{ amount_cents: 1000 }] }
		});
		expect(badTotal.status).toBe(400);
		expect((await readJson(badTotal)).error).toMatchObject({ code: 'INVALID_TRANSACTION_TOTAL' });

		const invalidPatch = await callHandler({
			handler: patchTransaction,
			db: testDb.db,
			params: { id: String(tx.id) },
			method: 'PATCH',
			body: { status: 'bad' }
		});
		expect(invalidPatch.status).toBe(400);
		expect((await readJson(invalidPatch)).error.message).toBe('Validation failed');

		const patchInvalidId = await callHandler({
			handler: patchTransaction,
			db: testDb.db,
			params: { id: 'abc' },
			method: 'PATCH',
			body: { memo: 'Nope' }
		});
		expect(patchInvalidId.status).toBe(400);

		const getFailure = await callHandler({
			handler: getTransaction,
			db: null,
			params: { id: String(tx.id) }
		});
		expect(getFailure.status).toBe(500);
		expect((await readJson(getFailure)).error.message).toBe('Failed to fetch transaction');

		const missingPatch = await callHandler({
			handler: patchTransaction,
			db: testDb.db,
			params: { id: '99999' },
			method: 'PATCH',
			body: { memo: 'Nope' }
		});
		expect(missingPatch.status).toBe(404);

		const patchFailure = await callHandler({
			handler: patchTransaction,
			db: null,
			params: { id: String(tx.id) },
			method: 'PATCH',
			body: { memo: 'X' }
		});
		expect(patchFailure.status).toBe(500);
		expect((await readJson(patchFailure)).error.message).toBe('Failed to update transaction');

		const deleteInvalid = await callHandler({
			handler: deleteTransaction,
			db: testDb.db,
			params: { id: 'abc' },
			method: 'DELETE'
		});
		expect(deleteInvalid.status).toBe(400);

		const deleteResponse = await callHandler({
			handler: deleteTransaction,
			db: testDb.db,
			params: { id: String(tx.id) },
			method: 'DELETE'
		});
		expect(deleteResponse.status).toBe(200);
		expect((await readJson(deleteResponse)).data.success).toBe(true);

		const deleteMissing = await callHandler({
			handler: deleteTransaction,
			db: testDb.db,
			params: { id: String(tx.id) },
			method: 'DELETE'
		});
		expect(deleteMissing.status).toBe(404);

		const deleteFailure = await callHandler({
			handler: deleteTransaction,
			db: null,
			params: { id: String(tx.id) },
			method: 'DELETE'
		});
		expect(deleteFailure.status).toBe(500);
		expect((await readJson(deleteFailure)).error.message).toBe('Failed to delete transaction');
	});

	it('lists attachments for a transaction', async () => {
		const tx = await seedTransaction(testDb.db, accountId);
		const attachments = new AttachmentRepository(testDb.db);
		await attachments.create({
			transaction_id: tx.id!,
			filename: 'receipt.pdf',
			file_path: '/tmp/receipt.pdf',
			file_size: 10,
			mime_type: 'application/pdf'
		} as any);

		const response = await callHandler({
			handler: getTransactionAttachments,
			db: testDb.db,
			params: { id: String(tx.id) }
		});
		expect(response.status).toBe(200);
		const body = await readJson(response);
		expect(body.data).toHaveLength(1);
		expect(body.data[0].filename).toBe('receipt.pdf');

		const failure = await callHandler({
			handler: getTransactionAttachments,
			db: null,
			params: { id: String(tx.id) }
		});
		expect(failure.status).toBe(500);
	});

	it('replaces transaction tags via PUT', async () => {
		const tag1 = await seedTag(testDb.db, { name: 'work' });
		const tag2 = await seedTag(testDb.db, { name: 'personal' });
		const tx = await seedTransaction(testDb.db, accountId);
		const repo = new TransactionRepository(testDb.db);

		const putResponse = await callHandler({
			handler: putTransactionTags,
			db: testDb.db,
			params: { id: String(tx.id) },
			method: 'PUT',
			body: { tag_ids: [tag1.id, tag2.id] }
		});
		expect(putResponse.status).toBe(200);
		expect((await readJson(putResponse)).data).toEqual({ success: true });
		expect((await repo.findById(tx.id!))?.tags?.map((t) => t.id).sort()).toEqual([tag1.id, tag2.id].sort());

		await callHandler({
			handler: putTransactionTags,
			db: testDb.db,
			params: { id: String(tx.id) },
			method: 'PUT',
			body: { tag_ids: [tag2.id] }
		});
		expect((await repo.findById(tx.id!))?.tags?.map((t) => t.id)).toEqual([tag2.id]);

		await callHandler({
			handler: putTransactionTags,
			db: testDb.db,
			params: { id: String(tx.id) },
			method: 'PUT',
			body: { tag_ids: [] }
		});
		expect((await repo.findById(tx.id!))?.tags).toEqual([]);
	});

	it('validates tag updates and handles failures', async () => {
		const tx = await seedTransaction(testDb.db, accountId);

		const invalidId = await callHandler({
			handler: putTransactionTags,
			db: testDb.db,
			params: { id: 'abc' },
			method: 'PUT',
			body: { tag_ids: [] }
		});
		expect(invalidId.status).toBe(400);
		expect((await readJson(invalidId)).error.message).toBe('Invalid transaction ID');

		const invalidBody = await callHandler({
			handler: putTransactionTags,
			db: testDb.db,
			params: { id: String(tx.id) },
			method: 'PUT',
			body: { tag_ids: 'not-an-array' }
		});
		expect(invalidBody.status).toBe(400);
		expect((await readJson(invalidBody)).error.message).toBe('tag_ids must be an array');

		const badTag = await callHandler({
			handler: putTransactionTags,
			db: testDb.db,
			params: { id: String(tx.id) },
			method: 'PUT',
			body: { tag_ids: [99999] }
		});
		expect(badTag.status).toBe(500);

		const dbFailure = await callHandler({
			handler: putTransactionTags,
			db: null,
			params: { id: String(tx.id) },
			method: 'PUT',
			body: { tag_ids: [] }
		});
		expect(dbFailure.status).toBe(500);
		expect((await readJson(dbFailure)).error.message).toBe('Failed to update transaction tags');
	});
});
