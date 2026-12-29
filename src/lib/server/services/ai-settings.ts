import type { Database } from '$lib/server/db';
import { AiSettingsRepository } from '$lib/server/repositories/ai-settings';
import { getAiApiKey } from '$lib/server/env';
import type { AiSettings } from '$lib/server/db/schema';

export class AiSettingsError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'AiSettingsError';
	}
}

export interface PublicAiSettings {
	enabled: boolean;
	baseUrl: string;
	model: string;
	hasApiKey: boolean;
	updatedAt: Date;
}

export interface ResolvedAiSettings {
	enabled: boolean;
	baseUrl: string;
	model: string;
	apiKey: string | null;
}

export interface UpdateAiSettingsInput {
	enabled: boolean;
	baseUrl: string;
	model: string;
}

export function normalizeBaseUrl(raw: string): string {
	let url: URL;
	try {
		url = new URL(raw.trim());
	} catch {
		throw new AiSettingsError('Base URL must be a valid http:// or https:// URL');
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw new AiSettingsError('Base URL must start with http:// or https://');
	}
	url.search = '';
	url.hash = '';
	const pathname = url.pathname.replace(/\/+$/, '');
	return `${url.origin}${pathname || '/v1'}`;
}

function toPublic(settings: AiSettings): PublicAiSettings {
	return {
		enabled: settings.enabled,
		baseUrl: settings.base_url,
		model: settings.model,
		hasApiKey: Boolean(getAiApiKey()),
		updatedAt: settings.updated_at
	};
}

export class AiSettingsService {
	private repo: AiSettingsRepository;

	constructor(db: Database) {
		this.repo = new AiSettingsRepository(db);
	}

	async getPublicSettings(): Promise<PublicAiSettings> {
		return toPublic(await this.repo.get());
	}

	async getResolvedSettings(): Promise<ResolvedAiSettings> {
		const settings = await this.repo.get();
		return {
			enabled: settings.enabled,
			baseUrl: settings.base_url,
			model: settings.model,
			apiKey: getAiApiKey()
		};
	}

	async updateSettings(input: UpdateAiSettingsInput): Promise<PublicAiSettings> {
		const baseUrl = normalizeBaseUrl(input.baseUrl);
		const model = input.model.trim();
		if (input.enabled && !model) {
			throw new AiSettingsError('Model is required when AI is enabled');
		}

		return toPublic(
			await this.repo.update({
				enabled: input.enabled,
				base_url: baseUrl,
				model
			})
		);
	}
}
