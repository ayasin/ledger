import { describe, expect, it } from 'vitest';
import { GET } from '../../src/routes/api/health/+server';
import { callHandler, readJson } from '../helpers/api';
import { createTestDb } from '../helpers/db';

describe('GET /api/health', () => {
	it('reports healthy when the database responds', async () => {
		const { db, close } = createTestDb();
		try {
			const response = await callHandler({
				handler: GET,
				db,
				url: 'http://localhost/api/health'
			});
			expect(response.status).toBe(200);
			const body = await readJson(response);
			expect(body.data).toMatchObject({
				status: 'healthy',
				database: 'connected'
			});
			expect(new Date(body.data.timestamp).toString()).not.toBe('Invalid Date');
		} finally {
			close();
		}
	});

	it('returns 503 when the database fails', async () => {
		const failingDb = {
			get: () => {
				throw new Error('database down');
			}
		};
		const response = await callHandler({
			handler: GET,
			db: failingDb,
			url: 'http://localhost/api/health'
		});
		expect(response.status).toBe(503);
		const body = await readJson(response);
		expect(body.error.message).toBe('Database connection failed');
	});
});
