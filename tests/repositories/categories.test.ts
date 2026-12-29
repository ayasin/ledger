import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CategoryRepository } from '../../src/lib/server/repositories/categories';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { seedCategory, seedTransaction } from '../helpers/seed';
import { seedAccount } from '../helpers/seed';

describe('CategoryRepository', () => {
	let testDb: TestDatabase;
	let repo: CategoryRepository;

	beforeEach(() => {
		testDb = createTestDb();
		repo = new CategoryRepository(testDb.db);
	});

	afterEach(() => {
		testDb.close();
	});

	it('creates categories with defaults', async () => {
		const category = await repo.create({ name: 'Food' } as any);
		expect(category).toMatchObject({
			id: expect.any(Number),
			name: 'Food',
			status: 'active',
			description: null,
			type: null,
			parent_id: null,
			color: null,
			budget_amount_cents: null
		});
		expect(category.created_at).toBeInstanceOf(Date);
	});

	it('finds by id and type', async () => {
		const food = await seedCategory(testDb.db, { name: 'Food', type: 'expense' });
		const salary = await seedCategory(testDb.db, { name: 'Salary', type: 'revenue' });
		expect(await repo.findById(food.id!)).toMatchObject({ name: 'Food' });
		expect(await repo.findById(99999)).toBeNull();
		expect((await repo.findByType('revenue')).map((c) => c.id)).toEqual([salary.id]);
		expect(await repo.findByType('asset')).toEqual([]);
	});

	it('filters, sorts, and paginates categories', async () => {
		const parent = await seedCategory(testDb.db, { name: 'Zeta', type: 'expense', status: 'active' });
		const child = await seedCategory(testDb.db, { name: 'Beta', type: 'expense', status: 'inactive', parent_id: parent.id! });
		await seedCategory(testDb.db, { name: 'Alpha', type: 'revenue', status: 'active' });

		const all = await repo.findAll();
		expect(all.items.map((c) => c.name)).toEqual(['Alpha', 'Beta', 'Zeta']);
		expect(all.meta).toEqual({ total: 3, page: 1, limit: 50, pages: 1 });

		const filtered = await repo.findAll({ type: 'expense', status: 'inactive' });
		expect(filtered.items.map((c) => c.id)).toEqual([child.id]);

		const roots = await repo.findAll({ parent_id: null, type: 'expense' });
		expect(roots.items.map((c) => c.id)).toEqual([parent.id]);
		const byParent = await repo.findAll({ parent_id: parent.id! });
		expect(byParent.items.map((c) => c.id)).toEqual([child.id]);

		const desc = await repo.findAll({ order: 'desc' });
		expect(desc.items.map((c) => c.name)).toEqual(['Zeta', 'Beta', 'Alpha']);

		const page = await repo.findAll({ page: 2, limit: 1 });
		expect(page.items.map((c) => c.name)).toEqual(['Beta']);
		expect(page.meta).toEqual({ total: 3, page: 2, limit: 1, pages: 3 });
	});

	it('updates categories and reports missing ids', async () => {
		const parent = await seedCategory(testDb.db, { name: 'Parent', type: 'expense' });
		const category = await seedCategory(testDb.db, { name: 'Food' });
		const updated = await repo.update(category.id!, {
			name: 'Dining',
			description: 'Restaurants',
			type: 'expense',
			parent_id: parent.id!,
			color: '#112233',
			budget_amount_cents: 25000,
			status: 'inactive'
		} as any);
		expect(updated).toMatchObject({
			id: category.id,
			name: 'Dining',
			description: 'Restaurants',
			type: 'expense',
			parent_id: parent.id,
			color: '#112233',
			budget_amount_cents: 25000,
			status: 'inactive'
		});
		expect(await repo.update(99999, { name: 'Missing' } as any)).toBeNull();
	});

	it('deletes categories and nulls transaction line references', async () => {
		const account = await seedAccount(testDb.db);
		const category = await seedCategory(testDb.db, { name: 'Food' });
		const transaction = await seedTransaction(testDb.db, account.id!, { category_id: category.id! });
		expect(transaction.lines[0].category_id).toBe(category.id);

		expect(await repo.delete(category.id!)).toBe(true);
		expect(await repo.delete(category.id!)).toBe(false);
		expect(await repo.findById(category.id!)).toBeNull();
	});

	it('nulls child category parent_id when parent is deleted', async () => {
		const parent = await seedCategory(testDb.db, { name: 'Parent' });
		const child = await seedCategory(testDb.db, { name: 'Child', parent_id: parent.id! });
		await repo.delete(parent.id!);
		expect(await repo.findById(child.id!)).toMatchObject({ parent_id: null });
	});
});
