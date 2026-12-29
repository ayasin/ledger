import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GET as listAccounts, POST as createAccount } from '../../src/routes/api/accounts/+server';
import {
	DELETE as deleteAccount,
	GET as getAccount,
	PATCH as patchAccount
} from '../../src/routes/api/accounts/[id]/+server';
import { callHandler, readJson } from '../helpers/api';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { seedAccount } from '../helpers/seed';

describe('accounts API', () => {
	let testDb: TestDatabase;

	beforeEach(() => {
		testDb = createTestDb();
	});

	afterEach(() => {
		testDb.close();
	});

	it('creates and lists accounts', async () => {
		const createResponse = await callHandler({
			handler: createAccount,
			db: testDb.db,
			method: 'POST',
			body: { code: '1000', name: 'Cash', type: 'asset' }
		});
		expect(createResponse.status).toBe(201);
		const created = await readJson(createResponse);
		expect(created.data).toMatchObject({
			id: expect.any(Number),
			code: '1000',
			name: 'Cash',
			type: 'asset',
			currency: 'USD',
			status: 'active'
		});

		await seedAccount(testDb.db, { code: '4000', name: 'Sales', type: 'revenue' });

		const listResponse = await callHandler({
			handler: listAccounts,
			db: testDb.db,
			url: 'http://localhost/api/accounts?type=asset&sort=code&order=desc&page=1&limit=10'
		});
		expect(listResponse.status).toBe(200);
		const list = await readJson(listResponse);
		expect(list.data).toHaveLength(1);
		expect(list.data[0].code).toBe('1000');
		expect(list.meta).toEqual({ total: 1, page: 1, limit: 10, pages: 1 });
	});

	it('returns validation errors for bad create payloads, bad query params, and malformed JSON', async () => {
		const badCreate = await callHandler({
			handler: createAccount,
			db: testDb.db,
			method: 'POST',
			body: { code: '', name: 'Cash', type: 'asset' }
		});
		expect(badCreate.status).toBe(400);
		expect((await readJson(badCreate)).error.message).toBe('Validation failed');

		const badQuery = await callHandler({
			handler: listAccounts,
			db: testDb.db,
			url: 'http://localhost/api/accounts?type=invalid'
		});
		expect(badQuery.status).toBe(400);
		expect((await readJson(badQuery)).error.message).toBe('Invalid query parameters');

		const malformed = await callHandler({
			handler: createAccount,
			db: testDb.db,
			method: 'POST',
			request: new Request('http://localhost/api/accounts', {
				method: 'POST',
				body: '{invalid json',
				headers: { 'content-type': 'application/json' }
			})
		});
		expect(malformed.status).toBe(500);
		expect((await readJson(malformed)).error.message).toBe('Failed to create account');
	});

	it('returns 500 when the database fails for create and list', async () => {
		const createResponse = await callHandler({
			handler: createAccount,
			db: null,
			method: 'POST',
			body: { code: '1000', name: 'Cash', type: 'asset' }
		});
		expect(createResponse.status).toBe(500);
		expect((await readJson(createResponse)).error.message).toBe('Failed to create account');

		const listResponse = await callHandler({
			handler: listAccounts,
			db: null
		});
		expect(listResponse.status).toBe(500);
		expect((await readJson(listResponse)).error.message).toBe('Failed to fetch accounts');
	});

	it('returns 500 on duplicate account codes', async () => {
		await seedAccount(testDb.db, { code: '1000' });
		const response = await callHandler({
			handler: createAccount,
			db: testDb.db,
			method: 'POST',
			body: { code: '1000', name: 'Duplicate', type: 'asset' }
		});
		expect(response.status).toBe(500);
	});

	it('gets, updates, and deletes an account by id', async () => {
		const account = await seedAccount(testDb.db, { code: '1000', name: 'Cash' });

		const getResponse = await callHandler({
			handler: getAccount,
			db: testDb.db,
			params: { id: String(account.id) }
		});
		expect(getResponse.status).toBe(200);
		expect((await readJson(getResponse)).data.id).toBe(account.id);

		const patchResponse = await callHandler({
			handler: patchAccount,
			db: testDb.db,
			params: { id: String(account.id) },
			method: 'PATCH',
			body: { name: 'Checking' }
		});
		expect(patchResponse.status).toBe(200);
		expect((await readJson(patchResponse)).data.name).toBe('Checking');

		const deleteResponse = await callHandler({
			handler: deleteAccount,
			db: testDb.db,
			params: { id: String(account.id) },
			method: 'DELETE'
		});
		expect(deleteResponse.status).toBe(200);
		expect(await readJson(deleteResponse)).toEqual({ data: { success: true } });

		const goneResponse = await callHandler({
			handler: getAccount,
			db: testDb.db,
			params: { id: String(account.id) }
		});
		expect(goneResponse.status).toBe(404);
	});

	it('returns 400 for invalid ids and 404 for missing accounts across methods', async () => {
		for (const handler of [getAccount, patchAccount, deleteAccount]) {
			const response = await callHandler({
				handler,
				db: testDb.db,
				params: { id: 'not-a-number' },
				method: handler === getAccount ? 'GET' : handler === patchAccount ? 'PATCH' : 'DELETE',
				body: handler === patchAccount ? { name: 'X' } : undefined
			});
			expect(response.status).toBe(400);
			expect((await readJson(response)).error.message).toBe('Invalid account ID');
		}

		const missingGet = await callHandler({ handler: getAccount, db: testDb.db, params: { id: '99999' } });
		expect(missingGet.status).toBe(404);
		const missingPatch = await callHandler({
			handler: patchAccount,
			db: testDb.db,
			params: { id: '99999' },
			method: 'PATCH',
			body: { name: 'Nope' }
		});
		expect(missingPatch.status).toBe(404);
		const missingDelete = await callHandler({
			handler: deleteAccount,
			db: testDb.db,
			params: { id: '99999' },
			method: 'DELETE'
		});
		expect(missingDelete.status).toBe(404);
	});

	it('returns validation errors for updates and 500s when database operations fail', async () => {
		const account = await seedAccount(testDb.db);
		const badPatch = await callHandler({
			handler: patchAccount,
			db: testDb.db,
			params: { id: String(account.id) },
			method: 'PATCH',
			body: { type: 'invalid' }
		});
		expect(badPatch.status).toBe(400);
		expect((await readJson(badPatch)).error.message).toBe('Validation failed');

		const failures = [
			{ handler: getAccount, method: 'GET', message: 'Failed to fetch account' },
			{ handler: patchAccount, method: 'PATCH', message: 'Failed to update account', body: { name: 'X' } },
			{ handler: deleteAccount, method: 'DELETE', message: 'Failed to delete account' }
		];
		for (const failure of failures) {
			const response = await callHandler({
				handler: failure.handler,
				db: null,
				params: { id: String(account.id) },
				method: failure.method,
				body: failure.body
			});
			expect(response.status).toBe(500);
			expect((await readJson(response)).error.message).toBe(failure.message);
		}
	});
});
