import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as getAiSettings, PUT as putAiSettings } from '../../src/routes/api/settings/ai/+server';
import { POST as testAiConnection } from '../../src/routes/api/settings/ai/test/+server';
import { AiSettingsRepository } from '../../src/lib/server/repositories/ai-settings';
import { callHandler, readJson } from '../helpers/api';
import { createTestDb, type TestDatabase } from '../helpers/db';

describe('AI settings API', () => {
	let testDb: TestDatabase;
	let repo: AiSettingsRepository;

	beforeEach(() => {
		testDb = createTestDb();
		repo = new AiSettingsRepository(testDb.db);
		vi.stubEnv('AI_API_KEY', '');
	});

	afterEach(() => {
		testDb.close();
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	});

	it('returns default settings without key material', async () => {
		const response = await callHandler({
			handler: getAiSettings,
			db: testDb.db,
			url: 'http://localhost/api/settings/ai'
		});
		expect(response.status).toBe(200);
		const body = await readJson(response);
		expect(body.data).toMatchObject({
			enabled: false,
			baseUrl: 'http://localhost:11434/v1',
			model: '',
			hasApiKey: false
		});
		expect(JSON.stringify(body)).not.toContain('api_key');
		expect(JSON.stringify(body)).not.toContain('apiKey');
	});

	it('saves normalized settings and reports env API key availability', async () => {
		vi.stubEnv('AI_API_KEY', 'env-secret');
		const response = await callHandler({
			handler: putAiSettings,
			db: testDb.db,
			method: 'PUT',
			url: 'http://localhost/api/settings/ai',
			body: {
				enabled: true,
				baseUrl: 'http://localhost:11434/',
				model: ' llama3.1 '
			}
		});
		expect(response.status).toBe(200);
		const body = await readJson(response);
		expect(body.data).toMatchObject({
			enabled: true,
			baseUrl: 'http://localhost:11434/v1',
			model: 'llama3.1',
			hasApiKey: true
		});
		expect(JSON.stringify(body)).not.toContain('env-secret');

		expect(await repo.get()).toMatchObject({
			enabled: true,
			base_url: 'http://localhost:11434/v1',
			model: 'llama3.1'
		});

		vi.stubEnv('AI_API_KEY', '');
		const withoutKey = await callHandler({
			handler: getAiSettings,
			db: testDb.db,
			url: 'http://localhost/api/settings/ai'
		});
		expect((await readJson(withoutKey)).data.hasApiKey).toBe(false);
	});

	it('validates settings payloads and malformed requests', async () => {
		const invalidCases = [
			{ enabled: true, baseUrl: 'not-a-url', model: 'llama3.1' },
			{ enabled: true, baseUrl: 'ftp://example.com', model: 'llama3.1' },
			{ enabled: true, baseUrl: 'http://localhost:11434/v1', model: '   ' },
			{ enabled: 'yes', baseUrl: 'http://localhost:11434/v1', model: 'llama3.1' }
		];
		for (const body of invalidCases) {
			const response = await callHandler({
				handler: putAiSettings,
				db: testDb.db,
				method: 'PUT',
				body
			});
			expect(response.status).toBe(400);
			expect((await readJson(response)).error.message).toBe('Validation failed');
		}

		const malformed = await callHandler({
			handler: putAiSettings,
			db: testDb.db,
			method: 'PUT',
			request: new Request('http://localhost/api/settings/ai', {
				method: 'PUT',
				body: 'not json'
			})
		});
		expect(malformed.status).toBe(500);
		expect((await readJson(malformed)).error.message).toBe('Failed to save AI settings');
	});

	it('handles DB failures when loading or saving settings', async () => {
		const loadFailure = await callHandler({ handler: getAiSettings, db: null });
		expect(loadFailure.status).toBe(500);
		expect((await readJson(loadFailure)).error.message).toBe('Failed to load AI settings');

		const saveFailure = await callHandler({
			handler: putAiSettings,
			db: null,
			method: 'PUT',
			body: { enabled: true, baseUrl: 'http://localhost:11434/v1', model: 'llama3.1' }
		});
		expect(saveFailure.status).toBe(500);
		expect((await readJson(saveFailure)).error.message).toBe('Failed to save AI settings');
	});

	it('fails connection tests cleanly when AI is disabled or not configured', async () => {
		const disabled = await callHandler({
			handler: testAiConnection,
			db: testDb.db,
			method: 'POST'
		});
		expect(disabled.status).toBe(400);
		expect((await readJson(disabled)).error).toMatchObject({
			code: 'AI_NOT_CONFIGURED',
			message: expect.stringContaining('disabled')
		});

		await repo.update({ enabled: true, model: '' });
		const unconfigured = await callHandler({
			handler: testAiConnection,
			db: testDb.db,
			method: 'POST'
		});
		expect(unconfigured.status).toBe(400);
		expect((await readJson(unconfigured)).error.message).toContain('not fully configured');
	});

	it('tests the connection against the configured endpoint', async () => {
		vi.stubEnv('AI_API_KEY', 'test-key');
		await callHandler({
			handler: putAiSettings,
			db: testDb.db,
			method: 'PUT',
			body: {
				enabled: true,
				baseUrl: 'http://localhost:11434/v1',
				model: 'llama3.1'
			}
		});
		const fetchMock = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ data: [{ id: 'llama3.1' }] }), { status: 200 })
		);
		vi.stubGlobal('fetch', fetchMock);

		const response = await callHandler({
			handler: testAiConnection,
			db: testDb.db,
			method: 'POST'
		});
		expect(response.status).toBe(200);
		expect((await readJson(response)).data).toMatchObject({
			ok: true,
			models: ['llama3.1'],
			modelAvailable: true
		});
		expect(fetchMock).toHaveBeenCalledWith(
			'http://localhost:11434/v1/models',
			expect.objectContaining({
				method: 'GET',
				headers: expect.objectContaining({ Authorization: 'Bearer test-key' })
			})
		);
	});

	it('returns provider errors as 502 and unexpected failures as 500', async () => {
		await callHandler({
			handler: putAiSettings,
			db: testDb.db,
			method: 'PUT',
			body: {
				enabled: true,
				baseUrl: 'http://localhost:11434/v1',
				model: 'llama3.1'
			}
		});
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(
				new Response(JSON.stringify({ error: { message: 'unauthorized' } }), { status: 401 })
			)
		);
		const providerFailure = await callHandler({
			handler: testAiConnection,
			db: testDb.db,
			method: 'POST'
		});
		expect(providerFailure.status).toBe(502);
		expect((await readJson(providerFailure)).error).toMatchObject({
			code: 'AI_PROVIDER_ERROR',
			message: 'unauthorized'
		});

		vi.stubGlobal(
			'fetch',
			vi.fn().mockRejectedValue(new Error('connection refused'))
		);
		const networkFailure = await callHandler({
			handler: testAiConnection,
			db: testDb.db,
			method: 'POST'
		});
		expect(networkFailure.status).toBe(502);

		const dbFailure = await callHandler({
			handler: testAiConnection,
			db: null,
			method: 'POST'
		});
		expect(dbFailure.status).toBe(500);
		expect((await readJson(dbFailure)).error.message).toBe('Failed to test AI connection');
	});
});
