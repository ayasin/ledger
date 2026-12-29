import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AttachmentRepository } from '../../src/lib/server/repositories/attachments';
import { TagRepository } from '../../src/lib/server/repositories/tags';
import { TransactionRepository } from '../../src/lib/server/repositories/transactions';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { seedAccount, seedTag, seedTransaction } from '../helpers/seed';

describe('TagRepository', () => {
	let testDb: TestDatabase;
	let repo: TagRepository;

	beforeEach(() => {
		testDb = createTestDb();
		repo = new TagRepository(testDb.db);
	});

	afterEach(() => {
		testDb.close();
	});

	it('creates, finds, updates, and deletes tags', async () => {
		const tag = await repo.create({ name: 'work', color: '#ff0000' } as any);
		expect(tag).toMatchObject({ id: expect.any(Number), name: 'work', color: '#ff0000' });
		expect(tag.created_at).toBeInstanceOf(Date);
		expect(await repo.findById(tag.id)).toMatchObject({ name: 'work' });
		expect(await repo.findById(99999)).toBeUndefined();

		const updated = await repo.update(tag.id, { name: 'office', color: null } as any);
		expect(updated).toMatchObject({ id: tag.id, name: 'office', color: null });
		expect(await repo.update(99999, { name: 'missing' } as any)).toBeUndefined();

		expect(await repo.delete(tag.id)).toBe(true);
		expect(await repo.delete(tag.id)).toBe(false);
	});

	it('filters, sorts, and paginates tags', async () => {
		await seedTag(testDb.db, { name: 'zeta' });
		await seedTag(testDb.db, { name: 'Alpha' });
		await seedTag(testDb.db, { name: 'beta' });

		const asc = await repo.findAll();
		expect(asc.items.map((t) => t.name)).toEqual(['Alpha', 'beta', 'zeta']);
		expect(asc.meta).toEqual({ total: 3, page: 1, limit: 50, pages: 1 });

		const desc = await repo.findAll({ order: 'desc' });
		expect(desc.items.map((t) => t.name)).toEqual(['zeta', 'beta', 'Alpha']);

		const page = await repo.findAll({ page: 2, limit: 2 });
		expect(page.items.map((t) => t.name)).toEqual(['zeta']);
		expect(page.meta).toEqual({ total: 3, page: 2, limit: 2, pages: 2 });
	});

	it('enforces unique tag names', async () => {
		await seedTag(testDb.db, { name: 'work' });
		await expect(repo.create({ name: 'work' } as any)).rejects.toThrow();
	});

	it('cascades transaction tag links when a tag is deleted', async () => {
		const account = await seedAccount(testDb.db);
		const tag = await seedTag(testDb.db, { name: 'work' });
		const transaction = await seedTransaction(testDb.db, account.id!);
		const txRepo = new TransactionRepository(testDb.db);
		await txRepo.addTag(transaction.id!, tag.id);
		expect((await txRepo.findById(transaction.id!))?.tags).toHaveLength(1);

		await repo.delete(tag.id);
		expect((await txRepo.findById(transaction.id!))?.tags).toEqual([]);
	});
});

describe('AttachmentRepository', () => {
	let testDb: TestDatabase;
	let repo: AttachmentRepository;
	let transactionRepo: TransactionRepository;

	beforeEach(() => {
		testDb = createTestDb();
		repo = new AttachmentRepository(testDb.db);
		transactionRepo = new TransactionRepository(testDb.db);
	});

	afterEach(() => {
		testDb.close();
	});

	it('creates and finds attachments', async () => {
		const account = await seedAccount(testDb.db);
		const tx = await seedTransaction(testDb.db, account.id!);
		const attachment = await repo.create({
			transaction_id: tx.id!,
			filename: 'receipt.pdf',
			file_path: '/tmp/receipt.pdf',
			file_size: 1234,
			mime_type: 'application/pdf',
			description: 'Receipt'
		} as any);
		expect(attachment).toMatchObject({
			id: expect.any(Number),
			transaction_id: tx.id,
			filename: 'receipt.pdf',
			file_size: 1234,
			description: 'Receipt'
		});
		expect(await repo.findById(attachment.id)).toMatchObject({ filename: 'receipt.pdf' });
		expect(await repo.findById(99999)).toBeNull();
		expect(await repo.findByTransactionId(tx.id!)).toEqual([attachment]);
		expect(await repo.findByTransactionId(99999)).toEqual([]);
	});

	it('deletes attachments by id and by transaction id', async () => {
		const account = await seedAccount(testDb.db);
		const tx1 = await seedTransaction(testDb.db, account.id!);
		const tx2 = await seedTransaction(testDb.db, account.id!);
		const base = {
			file_path: '/tmp/file',
			file_size: 10,
			mime_type: 'text/plain'
		};
		const a1 = await repo.create({ ...base, transaction_id: tx1.id!, filename: 'a.txt' } as any);
		const a2 = await repo.create({ ...base, transaction_id: tx1.id!, filename: 'b.txt' } as any);
		const a3 = await repo.create({ ...base, transaction_id: tx2.id!, filename: 'c.txt' } as any);

		expect(await repo.delete(a1.id)).toBe(true);
		expect(await repo.delete(a1.id)).toBe(false);
		expect(await repo.deleteByTransactionId(tx1.id!)).toBe(1);
		expect(await repo.findByTransactionId(tx1.id!)).toEqual([]);
		expect(await repo.findById(a2.id)).toBeNull();
		expect(await repo.findById(a3.id)).not.toBeNull();
	});

	it('cascades attachment rows when their transaction is deleted', async () => {
		const account = await seedAccount(testDb.db);
		const tx = await seedTransaction(testDb.db, account.id!);
		await repo.create({
			transaction_id: tx.id!,
			filename: 'receipt.pdf',
			file_path: '/tmp/receipt.pdf',
			file_size: 10,
			mime_type: 'application/pdf'
		} as any);
		expect(await repo.findByTransactionId(tx.id!)).toHaveLength(1);
		await transactionRepo.delete(tx.id!);
		expect(await repo.findByTransactionId(tx.id!)).toEqual([]);
	});
});
