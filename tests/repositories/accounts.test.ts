import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AccountRepository } from '../../src/lib/server/repositories/accounts';
import { TransactionRepository } from '../../src/lib/server/repositories/transactions';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { seedAccount, seedTransaction } from '../helpers/seed';

describe('AccountRepository', () => {
	let testDb: TestDatabase;
	let repo: AccountRepository;

	beforeEach(() => {
		testDb = createTestDb();
		repo = new AccountRepository(testDb.db);
	});

	afterEach(() => {
		testDb.close();
	});

	it('creates an account with defaults', async () => {
		const account = await repo.create({ code: '1000', name: 'Cash', type: 'asset' } as any);
		expect(account).toMatchObject({
			id: expect.any(Number),
			code: '1000',
			name: 'Cash',
			type: 'asset',
			currency: 'USD',
			status: 'active',
			description: null,
			parent_id: null
		});
		expect(account.created_at).toBeInstanceOf(Date);
		expect(account.updated_at).toBeInstanceOf(Date);
	});

	it('finds accounts by id, code, and type', async () => {
		const cash = await seedAccount(testDb.db, { code: '1000', name: 'Cash', type: 'asset' });
		const revenue = await seedAccount(testDb.db, { code: '4000', name: 'Sales', type: 'revenue' });

		expect(await repo.findById(cash.id!)).toMatchObject({ code: '1000' });
		expect(await repo.findById(99999)).toBeNull();
		expect(await repo.findByCode('4000')).toMatchObject({ name: 'Sales' });
		expect(await repo.findByCode('missing')).toBeNull();
		expect((await repo.findByType('revenue')).map((a) => a.id)).toEqual([revenue.id]);
		expect(await repo.findByType('expense')).toEqual([]);
	});

	it('filters, sorts, and paginates accounts', async () => {
		const a1 = await seedAccount(testDb.db, { code: '3000', name: 'Zeta', type: 'asset', status: 'active' });
		const a2 = await seedAccount(testDb.db, { code: '1000', name: 'Alpha', type: 'asset', status: 'inactive' });
		const a3 = await seedAccount(testDb.db, { code: '2000', name: 'Beta', type: 'asset', status: 'active', parent_id: a1.id! });
		await seedAccount(testDb.db, { code: '4000', name: 'Revenue', type: 'revenue', status: 'active' });

		const byType = await repo.findAll({ type: 'asset' });
		expect(byType.items.map((a) => a.code)).toEqual(['1000', '2000', '3000']);
		expect(byType.meta).toEqual({ total: 3, page: 1, limit: 50, pages: 1 });

		const byStatus = await repo.findAll({ status: 'inactive' });
		expect(byStatus.items.map((a) => a.id)).toEqual([a2.id]);

		const byParent = await repo.findAll({ parent_id: a1.id! });
		expect(byParent.items.map((a) => a.id)).toEqual([a3.id]);
		const rootOnly = await repo.findAll({ parent_id: null, type: 'asset' });
		expect(rootOnly.items.map((a) => a.code)).toEqual(['1000', '3000']);

		const byNameDesc = await repo.findAll({ sort: 'name', order: 'desc' });
		expect(byNameDesc.items.map((a) => a.name)).toEqual(['Zeta', 'Revenue', 'Beta', 'Alpha']);

		const page2 = await repo.findAll({ type: 'asset', sort: 'code', order: 'asc', page: 2, limit: 2 });
		expect(page2.items.map((a) => a.code)).toEqual(['3000']);
		expect(page2.meta).toEqual({ total: 3, page: 2, limit: 2, pages: 2 });
	});

	it('updates accounts and returns null for missing ids', async () => {
		const parent = await seedAccount(testDb.db, { code: '0000', name: 'Root', type: 'asset' });
		const account = await seedAccount(testDb.db, { code: '1000', name: 'Cash' });
		const updated = await repo.update(account.id!, {
			code: '1001',
			name: 'Checking',
			type: 'liability',
			description: 'Bank account',
			parent_id: parent.id!,
			currency: 'EUR',
			status: 'inactive'
		} as any);
		expect(updated).toMatchObject({
			id: account.id,
			code: '1001',
			name: 'Checking',
			type: 'liability',
			description: 'Bank account',
			parent_id: parent.id,
			currency: 'EUR',
			status: 'inactive'
		});
		expect(await repo.update(99999, { name: 'Nope' } as any)).toBeNull();
	});

	it('deletes accounts and reports whether a row was removed', async () => {
		const account = await seedAccount(testDb.db, { code: '1000' });
		expect(await repo.delete(account.id!)).toBe(true);
		expect(await repo.findById(account.id!)).toBeNull();
		expect(await repo.delete(account.id!)).toBe(false);
	});

	it('enforces unique account codes', async () => {
		await seedAccount(testDb.db, { code: '1000' });
		await expect(repo.create({ code: '1000', name: 'Duplicate', type: 'asset' } as any)).rejects.toThrow();
	});

	it('sets child parent_id to null when a parent account is deleted', async () => {
		const parent = await seedAccount(testDb.db, { code: '1000', name: 'Parent' });
		const child = await seedAccount(testDb.db, { code: '1100', name: 'Child', parent_id: parent.id! });
		await repo.delete(parent.id!);
		expect(await repo.findById(child.id!)).toMatchObject({ parent_id: null });
	});

	it('restricts deletion of accounts referenced by transactions', async () => {
		const account = await seedAccount(testDb.db, { code: '1000' });
		await seedTransaction(testDb.db, account.id!);
		await expect(repo.delete(account.id!)).rejects.toThrow();
		expect(await repo.findById(account.id!)).not.toBeNull();
		expect(await new TransactionRepository(testDb.db).findAll()).toMatchObject({
			meta: { total: 1 }
		});
	});
});
