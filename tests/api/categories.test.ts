import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	GET as listCategories,
	POST as createCategory
} from '../../src/routes/api/categories/+server';
import {
	DELETE as deleteCategory,
	GET as getCategory,
	PATCH as patchCategory
} from '../../src/routes/api/categories/[id]/+server';
import { callHandler, readJson } from '../helpers/api';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { seedCategory } from '../helpers/seed';

describe('categories API', () => {
	let testDb: TestDatabase;

	beforeEach(() => {
		testDb = createTestDb();
	});

	afterEach(() => {
		testDb.close();
	});

	it('creates and lists categories with filters', async () => {
		const createResponse = await callHandler({
			handler: createCategory,
			db: testDb.db,
			method: 'POST',
			body: { name: 'Food', color: '#112233', budget_amount_cents: 50000 }
		});
		expect(createResponse.status).toBe(201);
		expect((await readJson(createResponse)).data).toMatchObject({
			name: 'Food',
			color: '#112233',
			budget_amount_cents: 50000,
			status: 'active'
		});

		await seedCategory(testDb.db, { name: 'Salary', type: 'revenue' });

		const listResponse = await callHandler({
			handler: listCategories,
			db: testDb.db,
			url: 'http://localhost/api/categories?type=revenue&status=active'
		});
		expect(listResponse.status).toBe(200);
		const list = await readJson(listResponse);
		expect(list.data.map((c: any) => c.name)).toEqual(['Salary']);
		expect(list.meta).toMatchObject({ total: 1, page: 1, limit: 50 });
	});

	it('validates creates, filters, and malformed JSON', async () => {
		const badCreate = await callHandler({
			handler: createCategory,
			db: testDb.db,
			method: 'POST',
			body: { name: 'Food', color: 'not-a-color' }
		});
		expect(badCreate.status).toBe(400);
		expect((await readJson(badCreate)).error.message).toBe('Validation failed');

		const badQuery = await callHandler({
			handler: listCategories,
			db: testDb.db,
			url: 'http://localhost/api/categories?order=sideways'
		});
		expect(badQuery.status).toBe(400);
		expect((await readJson(badQuery)).error.message).toBe('Invalid query parameters');

		const malformed = await callHandler({
			handler: createCategory,
			db: testDb.db,
			method: 'POST',
			request: new Request('http://localhost/api/categories', {
				method: 'POST',
				body: 'not json'
			})
		});
		expect(malformed.status).toBe(500);
	});

	it('handles DB failures for list and create', async () => {
		const list = await callHandler({ handler: listCategories, db: null });
		expect(list.status).toBe(500);
		expect((await readJson(list)).error.message).toBe('Failed to fetch categories');

		const create = await callHandler({
			handler: createCategory,
			db: null,
			method: 'POST',
			body: { name: 'Food' }
		});
		expect(create.status).toBe(500);
		expect((await readJson(create)).error.message).toBe('Failed to create category');
	});

	it('gets, updates, and deletes categories by id', async () => {
		const category = await seedCategory(testDb.db, { name: 'Food' });

		const getResponse = await callHandler({
			handler: getCategory,
			db: testDb.db,
			params: { id: String(category.id) }
		});
		expect(getResponse.status).toBe(200);
		expect((await readJson(getResponse)).data.name).toBe('Food');

		const patchResponse = await callHandler({
			handler: patchCategory,
			db: testDb.db,
			params: { id: String(category.id) },
			method: 'PATCH',
			body: { description: 'Meals' }
		});
		expect(patchResponse.status).toBe(200);
		expect((await readJson(patchResponse)).data.description).toBe('Meals');

		const deleteResponse = await callHandler({
			handler: deleteCategory,
			db: testDb.db,
			params: { id: String(category.id) },
			method: 'DELETE'
		});
		expect(deleteResponse.status).toBe(200);
		expect((await readJson(deleteResponse)).data.success).toBe(true);

		const gone = await callHandler({
			handler: getCategory,
			db: testDb.db,
			params: { id: String(category.id) }
		});
		expect(gone.status).toBe(404);
	});

	it('returns 400/404 for invalid or missing ids and 500 on failures', async () => {
		for (const [handler, method, body] of [
			[getCategory, 'GET', undefined],
			[patchCategory, 'PATCH', { name: 'X' }],
			[deleteCategory, 'DELETE', undefined]
		] as const) {
			const invalid = await callHandler({
				handler,
				db: testDb.db,
				params: { id: 'abc' },
				method,
				body
			});
			expect(invalid.status).toBe(400);
			expect((await readJson(invalid)).error.message).toBe('Invalid category ID');

			const missing = await callHandler({
				handler,
				db: testDb.db,
				params: { id: '99999' },
				method,
				body
			});
			expect(missing.status).toBe(404);
		}

		const category = await seedCategory(testDb.db);
		const badPatch = await callHandler({
			handler: patchCategory,
			db: testDb.db,
			params: { id: String(category.id) },
			method: 'PATCH',
			body: { budget_amount_cents: -5 }
		});
		expect(badPatch.status).toBe(400);
		expect((await readJson(badPatch)).error.message).toBe('Validation failed');

		for (const [handler, method, body, message] of [
			[getCategory, 'GET', undefined, 'Failed to fetch category'],
			[patchCategory, 'PATCH', { name: 'X' }, 'Failed to update category'],
			[deleteCategory, 'DELETE', undefined, 'Failed to delete category']
		] as const) {
			const response = await callHandler({
				handler,
				db: null,
				params: { id: String(category.id) },
				method,
				body
			});
			expect(response.status).toBe(500);
			expect((await readJson(response)).error.message).toBe(message);
		}
	});
});
