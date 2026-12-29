import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiConfigError, AiProviderError, AiService } from '../../src/lib/server/services/ai';
import { AiSettingsService } from '../../src/lib/server/services/ai-settings';
import { AiSettingsRepository } from '../../src/lib/server/repositories/ai-settings';
import { createTestDb, type TestDatabase } from '../helpers/db';

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json' }
	});
}

describe('AiService', () => {
	let testDb: TestDatabase;
	let settingsService: AiSettingsService;
	let repo: AiSettingsRepository;
	let fetchMock: ReturnType<typeof vi.fn>;
	let service: AiService;

	beforeEach(async () => {
		testDb = createTestDb();
		settingsService = new AiSettingsService(testDb.db);
		repo = new AiSettingsRepository(testDb.db);
		fetchMock = vi.fn();
		vi.stubEnv('AI_API_KEY', '');
		service = new AiService(testDb.db, fetchMock as unknown as typeof fetch);
		await settingsService.updateSettings({
			enabled: true,
			baseUrl: 'http://localhost:11434/v1',
			model: 'llama3.1'
		});
	});

	afterEach(() => {
		testDb.close();
		vi.unstubAllEnvs();
	});

	it('rejects requests when AI is disabled or not configured', async () => {
		await settingsService.updateSettings({
			enabled: false,
			baseUrl: 'http://localhost:11434/v1',
			model: 'llama3.1'
		});
		await expect(service.listModels()).rejects.toThrow(AiConfigError);
		await expect(service.chatCompletion([{ role: 'user', content: 'hi' }])).rejects.toThrow(
			'AI features are disabled'
		);
		await expect(service.testConnection()).rejects.toThrow(AiConfigError);

		await repo.update({ enabled: true, model: '' });
		await expect(service.listModels()).rejects.toThrow('not fully configured');
	});

	it('lists models from the OpenAI-compatible endpoint without an API key', async () => {
		fetchMock.mockResolvedValue(
			jsonResponse({
				object: 'list',
				data: [{ id: 'llama3.1' }, { id: 42 }, { id: 'qwen3' }]
			})
		);
		const models = await service.listModels();
		expect(models).toEqual(['llama3.1', 'qwen3']);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe('http://localhost:11434/v1/models');
		expect(init.method).toBe('GET');
		expect(init.headers.Accept).toBe('application/json');
		expect(init.headers.Authorization).toBeUndefined();
		expect(init.signal).toBeInstanceOf(AbortSignal);
	});

	it('sends the environment API key as a bearer token when configured', async () => {
		vi.stubEnv('AI_API_KEY', 'sk-secret');
		await settingsService.updateSettings({
			enabled: true,
			baseUrl: 'https://ai.example.com/v1',
			model: 'llama3.1'
		});
		fetchMock.mockResolvedValue(jsonResponse({ data: [] }));
		expect(await service.listModels()).toEqual([]);
		const [, init] = fetchMock.mock.calls[0];
		expect(fetchMock.mock.calls[0][0]).toBe('https://ai.example.com/v1/models');
		expect(init.headers.Authorization).toBe('Bearer sk-secret');
		expect(fetchMock.mock.calls[0][0]).not.toContain('sk-secret');
		expect(init.body).toBeUndefined();
	});

	it('returns an empty list when the models response has no valid data array', async () => {
		fetchMock.mockResolvedValueOnce(jsonResponse({ data: 'none' }));
		expect(await service.listModels()).toEqual([]);
		fetchMock.mockResolvedValueOnce(jsonResponse({}));
		expect(await service.listModels()).toEqual([]);
	});

	it('calls chat completions with model, messages, and optional parameters', async () => {
		fetchMock.mockImplementation(async () =>
			jsonResponse({
				id: 'chatcmpl-1',
				model: 'llama3.1',
				choices: [{ message: { role: 'assistant', content: 'Hello' } }]
			})
		);
		const result = await service.chatCompletion(
			[
				{ role: 'system', content: 'Be helpful' },
				{ role: 'user', content: 'Hi' }
			],
			{ temperature: 0.2, maxTokens: 100, timeoutMs: 5000 }
		);
		expect(result.choices[0].message.content).toBe('Hello');
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe('http://localhost:11434/v1/chat/completions');
		expect(init.method).toBe('POST');
		expect(init.headers['Content-Type']).toBe('application/json');
		expect(JSON.parse(init.body)).toEqual({
			model: 'llama3.1',
			messages: [
				{ role: 'system', content: 'Be helpful' },
				{ role: 'user', content: 'Hi' }
			],
			temperature: 0.2,
			max_tokens: 100
		});

		await service.chatCompletion([{ role: 'user', content: 'Hi' }], { model: 'override' });
		expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
			model: 'override',
			messages: [{ role: 'user', content: 'Hi' }]
		});
	});

	it('surfaces provider errors without leaking request details', async () => {
		fetchMock.mockResolvedValueOnce(
			jsonResponse({ error: { message: 'model not found' } }, 404)
		);
		await expect(service.listModels()).rejects.toMatchObject({
			name: 'AiProviderError',
			message: 'model not found',
			status: 404
		});

		fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'bad request' }, 400));
		await expect(service.listModels()).rejects.toThrow('bad request');

		fetchMock.mockResolvedValueOnce(new Response('plain error', { status: 503 }));
		await expect(service.listModels()).rejects.toThrow('HTTP 503');

		fetchMock.mockResolvedValueOnce(new Response('not json', { status: 200 }));
		await expect(service.listModels()).rejects.toThrow('invalid JSON response');

		fetchMock.mockResolvedValueOnce(new Response('', { status: 200 }));
		await expect(service.listModels()).rejects.toThrow('empty response');

		fetchMock.mockRejectedValueOnce(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
		await expect(service.listModels()).rejects.toThrow('timed out');

		fetchMock.mockRejectedValueOnce(Object.assign(new Error('aborted'), { name: 'AbortError' }));
		await expect(service.listModels()).rejects.toThrow('timed out');

		fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
		const networkError = await service.listModels().catch((error) => error);
		expect(networkError).toBeInstanceOf(AiProviderError);
		expect(networkError.message).toBe('Could not connect to the AI provider');
	});

	it('tests connectivity and reports model availability and latency', async () => {
		fetchMock.mockResolvedValue(
			jsonResponse({ data: [{ id: 'llama3.1' }, { id: 'mistral' }] })
		);
		const result = await service.testConnection();
		expect(result).toMatchObject({
			ok: true,
			models: ['llama3.1', 'mistral'],
			modelAvailable: true
		});
		expect(result.latencyMs).toBeGreaterThanOrEqual(0);

		fetchMock.mockResolvedValue(jsonResponse({ data: [{ id: 'mistral' }] }));
		expect(await service.testConnection()).toMatchObject({ modelAvailable: false });
	});

});
