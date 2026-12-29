import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AiSettingsRepository } from '../../src/lib/server/repositories/ai-settings';
import { createTestDb, type TestDatabase } from '../helpers/db';

describe('AiSettingsRepository', () => {
	let testDb: TestDatabase;
	let repo: AiSettingsRepository;

	beforeEach(() => {
		testDb = createTestDb();
		repo = new AiSettingsRepository(testDb.db);
	});

	afterEach(() => {
		testDb.close();
	});

	it('returns the default settings row', async () => {
		const settings = await repo.get();
		expect(settings).toMatchObject({
			id: 1,
			enabled: false,
			base_url: 'http://localhost:11434/v1',
			model: ''
		});
		expect(settings.created_at).toBeInstanceOf(Date);
		expect(settings.updated_at).toBeInstanceOf(Date);
		expect(settings).not.toHaveProperty('api_key_encrypted');
	});

	it('updates settings partially and preserves unspecified fields', async () => {
		const updated = await repo.update({
			enabled: true,
			base_url: 'http://ollama:11434/v1',
			model: 'llama3.1'
		});
		expect(updated).toMatchObject({
			enabled: true,
			base_url: 'http://ollama:11434/v1',
			model: 'llama3.1'
		});

		const modelOnly = await repo.update({ model: 'qwen3' });
		expect(modelOnly).toMatchObject({
			enabled: true,
			base_url: 'http://ollama:11434/v1',
			model: 'qwen3'
		});

		const disabled = await repo.update({ enabled: false });
		expect(disabled.enabled).toBe(false);
		expect((await repo.get()).model).toBe('qwen3');
	});

	it('recovers if the singleton row is missing', async () => {
		testDb.db.run('DELETE FROM ai_settings WHERE id = 1');
		const settings = await repo.get();
		expect(settings).toMatchObject({
			id: 1,
			enabled: false,
			base_url: 'http://localhost:11434/v1'
		});

		testDb.db.run('DELETE FROM ai_settings WHERE id = 1');
		const updated = await repo.update({ model: 'recovered' });
		expect(updated.model).toBe('recovered');
	});
});
