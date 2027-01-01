import type { Database } from '$lib/server/db';
import { AiSettingsService } from '$lib/server/services/ai-settings';
import type { ZodType } from 'zod';

export interface ChatContentPartText {
	type: 'text';
	text: string;
}

export interface ChatContentPartImage {
	type: 'image_url';
	image_url: { url: string };
}

export type ChatContentPart = ChatContentPartText | ChatContentPartImage;

export interface ToolCall {
	id: string;
	type: 'function';
	function: {
		name: string;
		arguments: string;
	};
}

export interface ChatMessage {
	role: 'system' | 'user' | 'assistant' | 'tool';
	content: string | ChatContentPart[] | null;
	tool_calls?: ToolCall[];
	tool_call_id?: string;
	name?: string;
}

export interface ToolDefinition {
	type: 'function';
	function: {
		name: string;
		description: string;
		parameters: Record<string, unknown>;
	};
}

export interface ChatCompletionOptions {
	model?: string;
	temperature?: number;
	maxTokens?: number;
	timeoutMs?: number;
	tools?: ToolDefinition[];
}

export interface StructuredToolCallOptions<T> {
	systemPrompt: string;
	userContent: string | ChatContentPart[];
	tool: ToolDefinition;
	schema: ZodType<T>;
	maxRetries?: number;
	model?: string;
	temperature?: number;
	maxTokens?: number;
	timeoutMs?: number;
	capability?: 'vision' | 'tools' | 'none';
}

export interface StructuredToolCallResult<T> {
	data: T;
	model: string;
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

export class StructuredOutputError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'StructuredOutputError';
	}
}

const DEFAULT_TIMEOUT_MS = 30_000;

function mapCapabilityError(error: unknown, capability: 'vision' | 'tools' | 'none'): never {
	if (error instanceof AiProviderError && capability !== 'none') {
		const message = error.message.toLowerCase();
		if (capability === 'vision' && /(image|vision|multimodal|content part)/.test(message)) {
			throw new AiConfigError(
				'The configured AI model does not support image input. Configure a vision-capable model in Settings.'
			);
		}
		if (capability === 'tools' && /(tool|function call|function_calling|tool_calls)/.test(message)) {
			throw new AiConfigError(
				'The configured AI model does not support tool calling. Configure a tool-capable model in Settings.'
			);
		}
	}
	throw error;
}

export class AiService {
	private settingsService: AiSettingsService;

	constructor(
		private db: Database,
		private fetchFn: typeof fetch = fetch
	) {
		this.settingsService = new AiSettingsService(db);
	}

	private async requireConfig() {
		const settings = await this.settingsService.getResolvedSettings();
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
		if (options.tools && options.tools.length > 0) payload.tools = options.tools;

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

	/**
	 * Requests a single structured response via a final tool call.
	 * Ollama Cloud does not support response_format JSON schema, so tool calling is our
	 * structured-output mechanism. Invalid output gets one corrective retry.
	 */
	async requestStructured<T>(
		options: StructuredToolCallOptions<T>
	): Promise<StructuredToolCallResult<T>> {
		const config = await this.requireConfig();
		const model = options.model || config.model;
		const maxRetries = options.maxRetries ?? 1;
		const messages: ChatMessage[] = [
			{ role: 'system', content: options.systemPrompt },
			{ role: 'user', content: options.userContent }
		];
		let lastError = 'No tool call returned';

		for (let attempt = 0; attempt <= maxRetries; attempt++) {
			let response: any;
			try {
				response = await this.chatCompletion(messages, {
					model,
					temperature: options.temperature,
					maxTokens: options.maxTokens,
					timeoutMs: options.timeoutMs,
					tools: [options.tool]
				});
			} catch (error) {
				mapCapabilityError(error, options.capability ?? 'tools');
			}

			const assistantMessage = response?.choices?.[0]?.message;
			const toolCalls: ToolCall[] = Array.isArray(assistantMessage?.tool_calls)
				? assistantMessage.tool_calls
				: [];
			const toolCall = toolCalls.find(
				(call) => call?.function?.name === options.tool.function.name
			);

			if (!toolCall) {
				lastError = `Expected tool call '${options.tool.function.name}' but none was returned`;
			} else {
				let parsedArgs: unknown;
				try {
					parsedArgs = JSON.parse(toolCall.function.arguments || '');
				} catch {
					lastError = 'Tool call arguments were not valid JSON';
					parsedArgs = undefined;
				}
				if (parsedArgs !== undefined) {
					const validation = options.schema.safeParse(parsedArgs);
					if (validation.success) {
						return { data: validation.data, model: response?.model || model };
					}
					lastError = validation.error.issues
						.map((issue) => `${issue.path.join('.') || 'value'}: ${issue.message}`)
						.join('; ');
				}
			}

			if (attempt < maxRetries) {
				messages.push({
					role: 'assistant',
					content: assistantMessage?.content ?? null,
					...(assistantMessage?.tool_calls ? { tool_calls: assistantMessage.tool_calls } : {})
				});
				messages.push({
					role: 'user',
					content: `Your previous response was invalid: ${lastError}. Call the tool '${options.tool.function.name}' with valid JSON arguments matching the schema.`
				});
			}
		}

		throw new StructuredOutputError(`AI returned an invalid structured response: ${lastError}`);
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
