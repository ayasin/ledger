import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GET as listTags, POST as createTag } from '../../src/routes/api/tags/+server';
import {
	DELETE as deleteTag,
	GET as getTag,
	PATCH as patchTag
} from '../../src/routes/api/tags/[id]/+server';
import { callHandler, readJson } from '../helpers/api';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { seedTag } from '../helpers/seed';

describe('tags API', () => {
	let testDb: TestDatabase;

	beforeEach(() => {
		testDb = createTestDb();
	});

	afterEach(() => {
		testDb.close();
	});

	it('creates and lists tags', async () => {
		const createResponse = await callHandler({
			handler: createTag,
			db: testDb.db,
			method: 'POST',
			body: { name: 'work', color: '#123456' }
		});
		expect(createResponse.status).toBe(201);
		expect((await readJson(createResponse)).data).toMatchObject({ name: 'work', color: '#123456' });

		await seedTag(testDb.db, { name: 'alpha' });
		const listResponse = await callHandler({
			handler: listTags,
			db: testDb.db,
			url: 'http://localhost/api/tags?sort=name&order=desc&page=1&limit=1'
		});
		expect(listResponse.status).toBe(200);
		const list = await readJson(listResponse);
		expect(list.data).toHaveLength(1);
		expect(list.data[0].name).toBe('work');
		expect(list.meta).toEqual({ total: 2, page: 1, limit: 1, pages: 2 });
	});

	it('validates tag payloads and query params', async () => {
		const badCreate = await callHandler({
			handler: createTag,
			db: testDb.db,
			method: 'POST',
			body: { name: '' }
		});
		expect(badCreate.status).toBe(400);
		expect((await readJson(badCreate)).error.message).toBe('Validation failed');

		const longColor = await callHandler({
			handler: createTag,
			db: testDb.db,
			method: 'POST',
			body: { name: 'tag', color: '#1234567' }
		});
		expect(longColor.status).toBe(400);

		const badQuery = await callHandler({
			handler: listTags,
			db: testDb.db,
			url: 'http://localhost/api/tags?sort=color&limit=5000'
		});
		expect(badQuery.status).toBe(400);
		expect((await readJson(badQuery)).error.message).toBe('Invalid query parameters');
	});

	it('handles duplicate tag names and DB failures', async () => {
		await seedTag(testDb.db, { name: 'work' });
		const duplicate = await callHandler({
			handler: createTag,
			db: testDb.db,
			method: 'POST',
			body: { name: 'work' }
		});
		expect(duplicate.status).toBe(500);

		const list = await callHandler({ handler: listTags, db: null });
		expect(list.status).toBe(500);
		expect((await readJson(list)).error.message).toBe('Failed to fetch tags');

		const create = await callHandler({
			handler: createTag,
			db: null,
			method: 'POST',
			body: { name: 'x' }
		});
		expect(create.status).toBe(500);
		expect((await readJson(create)).error.message).toBe('Failed to create tag');
	});

	it('gets, updates, and deletes tags by id', async () => {
		const tag = await seedTag(testDb.db, { name: 'work' });

		const getResponse = await callHandler({
			handler: getTag,
			db: testDb.db,
			params: { id: String(tag.id) }
		});
		expect(getResponse.status).toBe(200);
		expect((await readJson(getResponse)).data.name).toBe('work');

		const patchResponse = await callHandler({
			handler: patchTag,
			db: testDb.db,
			params: { id: String(tag.id) },
			method: 'PATCH',
			body: { name: 'office', color: null }
		});
		expect(patchResponse.status).toBe(200);
		expect((await readJson(patchResponse)).data).toMatchObject({ name: 'office', color: null });

		const deleteResponse = await callHandler({
			handler: deleteTag,
			db: testDb.db,
			params: { id: String(tag.id) },
			method: 'DELETE'
		});
		expect(deleteResponse.status).toBe(200);
		expect((await readJson(deleteResponse)).data.success).toBe(true);

		const gone = await callHandler({ handler: getTag, db: testDb.db, params: { id: String(tag.id) } });
		expect(gone.status).toBe(404);
	});

	it('returns 400/404 for invalid or missing ids and 500 on failures', async () => {
		for (const [handler, method, body] of [
			[getTag, 'GET', undefined],
			[patchTag, 'PATCH', { name: 'X' }],
			[deleteTag, 'DELETE', undefined]
		] as const) {
			const invalid = await callHandler({
				handler,
				db: testDb.db,
				params: { id: 'abc' },
				method,
				body
			});
			expect(invalid.status).toBe(400);
			expect((await readJson(invalid)).error.message).toBe('Invalid tag ID');

			const missing = await callHandler({
				handler,
				db: testDb.db,
				params: { id: '99999' },
				method,
				body
			});
			expect(missing.status).toBe(404);
		}

		const tag = await seedTag(testDb.db);
		const badPatch = await callHandler({
			handler: patchTag,
			db: testDb.db,
			params: { id: String(tag.id) },
			method: 'PATCH',
			body: { name: '' }
		});
		expect(badPatch.status).toBe(400);
		expect((await readJson(badPatch)).error.message).toBe('Validation failed');

		for (const [handler, method, body, message] of [
			[getTag, 'GET', undefined, 'Failed to fetch tag'],
			[patchTag, 'PATCH', { name: 'X' }, 'Failed to update tag'],
			[deleteTag, 'DELETE', undefined, 'Failed to delete tag']
		] as const) {
			const response = await callHandler({
				handler,
				db: null,
				params: { id: String(tag.id) },
				method,
				body
			});
			expect(response.status).toBe(500);
			expect((await readJson(response)).error.message).toBe(message);
		}
	});
});
