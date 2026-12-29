import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { POST as login } from '../../src/routes/api/auth/login/+server';
import { callHandler, readJson } from '../helpers/api';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { seedUser } from '../helpers/seed';

describe('POST /api/auth/login', () => {
	let testDb: TestDatabase;

	beforeEach(() => {
		testDb = createTestDb();
	});

	afterEach(() => {
		testDb.close();
	});

	it('returns a JWT and user info for valid credentials', async () => {
		const user = await seedUser(testDb.db, { email: 'login@example.com', password: 'password123' });
		const response = await callHandler({
			handler: login,
			db: testDb.db,
			method: 'POST',
			body: { email: 'login@example.com', password: 'password123' }
		});
		expect(response.status).toBe(200);
		const body = await readJson(response);
		expect(typeof body.data.token).toBe('string');
		expect(body.data.user).toEqual({
			id: user.id,
			email: 'login@example.com',
			name: 'Test User'
		});
	});

	it('rejects unknown, inactive, and wrong-password users with 401', async () => {
		await seedUser(testDb.db, { email: 'active@example.com', password: 'password123' });
		await seedUser(testDb.db, {
			email: 'inactive@example.com',
			password: 'password123',
			is_active: false
		});

		for (const payload of [
			{ email: 'missing@example.com', password: 'password123' },
			{ email: 'active@example.com', password: 'wrong-password' },
			{ email: 'inactive@example.com', password: 'password123' }
		]) {
			const response = await callHandler({
				handler: login,
				db: testDb.db,
				method: 'POST',
				body: payload
			});
			expect(response.status).toBe(401);
			expect((await readJson(response)).error.message).toBe('Invalid credentials');
		}
	});

	it('returns 400 for validation failures and 500 for malformed JSON or DB errors', async () => {
		const invalid = await callHandler({
			handler: login,
			db: testDb.db,
			method: 'POST',
			body: { email: 'not-an-email', password: 'short' }
		});
		expect(invalid.status).toBe(400);
		expect((await readJson(invalid)).error.message).toBe('Validation failed');

		const malformed = await callHandler({
			handler: login,
			db: testDb.db,
			method: 'POST',
			request: new Request('http://localhost/api/auth/login', {
				method: 'POST',
				body: '{bad'
			})
		});
		expect(malformed.status).toBe(500);
		expect((await readJson(malformed)).error.message).toBe('Login failed');

		const failure = await callHandler({
			handler: login,
			db: null,
			method: 'POST',
			body: { email: 'login@example.com', password: 'password123' }
		});
		expect(failure.status).toBe(500);
	});
});
