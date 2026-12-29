import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	AiSettingsService,
	normalizeBaseUrl
} from '../../src/lib/server/services/ai-settings';
import { createTestDb, type TestDatabase } from '../helpers/db';

describe('normalizeBaseUrl', () => {
	it('normalizes hosts and trailing slashes', () => {
		expect(normalizeBaseUrl('http://localhost:11434')).toBe('http://localhost:11434/v1');
		expect(normalizeBaseUrl('http://localhost:11434/')).toBe('http://localhost:11434/v1');
		expect(normalizeBaseUrl('http://localhost:11434/v1/')).toBe('http://localhost:11434/v1');
		expect(normalizeBaseUrl(' https://example.com/openai/v1/// ')).toBe(
			'https://example.com/openai/v1'
		);
	});

	it('strips query strings and fragments', () => {
		expect(normalizeBaseUrl('http://localhost:11434/v1?debug=1#frag')).toBe(
			'http://localhost:11434/v1'
		);
	});

	it('rejects invalid or non-http URLs', () => {
		expect(() => normalizeBaseUrl('not a url')).toThrow('valid http:// or https:// URL');
		expect(() => normalizeBaseUrl('ftp://example.com')).toThrow(
			'must start with http:// or https://'
		);
	});
});

describe('AiSettingsService', () => {
	let testDb: TestDatabase;
	let service: AiSettingsService;

	beforeEach(() => {
		testDb = createTestDb();
		service = new AiSettingsService(testDb.db);
		vi.stubEnv('AI_API_KEY', '');
	});

	afterEach(() => {
		testDb.close();
		vi.unstubAllEnvs();
	});

	it('returns public settings without exposing any key material', async () => {
		const initial = await service.getPublicSettings();
		expect(initial).toMatchObject({
			enabled: false,
			baseUrl: 'http://localhost:11434/v1',
			model: '',
			hasApiKey: false
		});
		expect(initial.updatedAt).toBeInstanceOf(Date);
		expect(initial).not.toHaveProperty('apiKey');
		expect(initial).not.toHaveProperty('api_key_encrypted');

		const saved = await service.updateSettings({
			enabled: true,
			baseUrl: 'http://localhost:11434',
			model: ' llama3.1 '
		});
		expect(saved).toMatchObject({
			enabled: true,
			baseUrl: 'http://localhost:11434/v1',
			model: 'llama3.1',
			hasApiKey: false
		});
		expect(saved).not.toHaveProperty('apiKey');
	});

	it('reports whether AI_API_KEY is configured in the environment', async () => {
		vi.stubEnv('AI_API_KEY', '  env-secret  ');
		const settings = await service.getPublicSettings();
		expect(settings.hasApiKey).toBe(true);
		expect(await service.getResolvedSettings()).toEqual({
			enabled: false,
			baseUrl: 'http://localhost:11434/v1',
			model: '',
			apiKey: 'env-secret'
		});
		expect(settings).not.toHaveProperty('apiKey');

		vi.stubEnv('AI_API_KEY', '   ');
		expect((await service.getPublicSettings()).hasApiKey).toBe(false);
		expect((await service.getResolvedSettings()).apiKey).toBeNull();
	});

	it('rejects enabling AI without a model', async () => {
		await expect(
			service.updateSettings({
				enabled: true,
				baseUrl: 'http://localhost:11434/v1',
				model: '   '
			})
		).rejects.toThrow('Model is required when AI is enabled');
	});

	it('resolves DB settings together with the env API key', async () => {
		vi.stubEnv('AI_API_KEY', 'resolved-key');
		await service.updateSettings({
			enabled: true,
			baseUrl: 'http://localhost:11434/v1',
			model: 'llama3.1'
		});
		expect(await service.getResolvedSettings()).toEqual({
			enabled: true,
			baseUrl: 'http://localhost:11434/v1',
			model: 'llama3.1',
			apiKey: 'resolved-key'
		});
	});
});
