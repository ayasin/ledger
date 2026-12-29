import type { Database } from '$lib/server/db';
import { AiSettingsError, AiSettingsService } from '$lib/server/services/ai-settings';

export interface ChatMessage {
	role: 'system' | 'user' | 'assistant';
	content: string;
}

export interface ChatCompletionOptions {
	model?: string;
	temperature?: number;
	maxTokens?: number;
	timeoutMs?: number;
}

export interface TestConnectionResult {
	ok: true;
	models: string[];
	modelAvailable: boolean;
	latencyMs: number;
}

export class AiConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'AiConfigError';
	}
}

export class AiProviderError extends Error {
	constructor(
		message: string,
		public status?: number
	) {
		super(message);
		this.name = 'AiProviderError';
	}
}

const DEFAULT_TIMEOUT_MS = 30_000;

export class AiService {
	private settingsService: AiSettingsService;

	constructor(
		db: Database,
		private fetchFn: typeof fetch = fetch
	) {
		this.settingsService = new AiSettingsService(db);
	}

	private async requireConfig() {
		let settings;
		try {
			settings = await this.settingsService.getResolvedSettings();
		} catch (error) {
			if (error instanceof AiSettingsError) {
				throw new AiConfigError(error.message);
			}
			throw error;
		}
		if (!settings.enabled) {
			throw new AiConfigError('AI features are disabled. Enable them in Settings.');
		}
		if (!settings.baseUrl || !settings.model) {
			throw new AiConfigError('AI provider is not fully configured. Set a base URL and model in Settings.');
		}
		return settings;
	}

	private async requestJson(
		path: string,
		init: RequestInit,
		config: { baseUrl: string; apiKey: string | null },
		timeoutMs = DEFAULT_TIMEOUT_MS
	): Promise<any> {
		const headers: Record<string, string> = {
			Accept: 'application/json',
			...(init.headers as Record<string, string> | undefined)
		};
		if (config.apiKey) {
			headers.Authorization = `Bearer ${config.apiKey}`;
		}

		let response: Response;
		try {
			response = await this.fetchFn(`${config.baseUrl}${path}`, {
				...init,
				headers,
				signal: AbortSignal.timeout(timeoutMs)
			});
		} catch (error) {
			if (
				error instanceof Error &&
				(error.name === 'TimeoutError' || error.name === 'AbortError')
			) {
				throw new AiProviderError('AI request timed out');
			}
			throw new AiProviderError('Could not connect to the AI provider');
		}

		const text = await response.text();
		let body: any = null;
		if (text) {
			try {
				body = JSON.parse(text);
			} catch {
				if (response.ok) {
					throw new AiProviderError('AI provider returned an invalid JSON response');
				}
			}
		}

		if (!response.ok) {
			const providerMessage =
				body?.error?.message ?? body?.message ?? `AI provider returned HTTP ${response.status}`;
			throw new AiProviderError(String(providerMessage).slice(0, 500), response.status);
		}

		if (body === null) {
			throw new AiProviderError('AI provider returned an empty response');
		}
		return body;
	}

	async listModels(): Promise<string[]> {
		const config = await this.requireConfig();
		const body = await this.requestJson('/models', { method: 'GET' }, config);
		if (!Array.isArray(body?.data)) return [];
		return body.data
			.map((model: any) => model?.id)
			.filter((id: unknown): id is string => typeof id === 'string');
	}

	async chatCompletion(messages: ChatMessage[], options: ChatCompletionOptions = {}): Promise<any> {
		const config = await this.requireConfig();
		const payload: Record<string, unknown> = {
			model: options.model || config.model,
			messages
		};
		if (options.temperature !== undefined) payload.temperature = options.temperature;
		if (options.maxTokens !== undefined) payload.max_tokens = options.maxTokens;

		return this.requestJson(
			'/chat/completions',
			{
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(payload)
			},
			config,
			options.timeoutMs
		);
	}

	async testConnection(): Promise<TestConnectionResult> {
		const config = await this.requireConfig();
		const start = Date.now();
		const models = await this.listModels();
		return {
			ok: true,
			models,
			modelAvailable: models.includes(config.model),
			latencyMs: Date.now() - start
		};
	}
}
