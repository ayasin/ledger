import type { Database, QueryParams } from '$lib/server/db';
import { mapAiSettings, type AiSettingsRow } from '$lib/server/db/mappers';
import type { AiSettings } from '$lib/server/db/schema';

export interface AiSettingsUpdate {
	enabled?: boolean;
	base_url?: string;
	model?: string;
}

export class AiSettingsRepository {
	constructor(private db: Database) {}

	async get(): Promise<AiSettings> {
		this.db.run('INSERT OR IGNORE INTO ai_settings (id) VALUES (1)');
		const row = this.db.get<AiSettingsRow>('SELECT * FROM ai_settings WHERE id = 1');
		return mapAiSettings(row!);
	}

	async update(data: AiSettingsUpdate): Promise<AiSettings> {
		this.db.run('INSERT OR IGNORE INTO ai_settings (id) VALUES (1)');

		const sets: string[] = [];
		const params: QueryParams = [];

		if (data.enabled !== undefined) {
			sets.push('enabled = ?');
			params.push(data.enabled ? 1 : 0);
		}
		if (data.base_url !== undefined) {
			sets.push('base_url = ?');
			params.push(data.base_url);
		}
		if (data.model !== undefined) {
			sets.push('model = ?');
			params.push(data.model);
		}
		sets.push('updated_at = unixepoch()');

		const row = this.db.get<AiSettingsRow>(
			`UPDATE ai_settings SET ${sets.join(', ')} WHERE id = 1 RETURNING *`,
			params
		);
		return mapAiSettings(row!);
	}
}
