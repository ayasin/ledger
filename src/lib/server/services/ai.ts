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
	reasoningEffort?: string;
}

export interface StructuredProgressEvent {
	attempt: number;
	kind: 'reasoning' | 'content' | 'tool';
	delta: string;
	toolName?: string;
}

interface ChatStreamProgressEvent {
	kind: 'reasoning' | 'content' | 'tool';
	delta: string;
	toolName?: string;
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
	reasoningEffort?: string;
	capability?: 'vision' | 'tools' | 'none';
	onProgress?: (event: StructuredProgressEvent) => void;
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
const FALLBACK_MAX_TOKENS = 131_072;
const MAX_ESCALATED_MAX_TOKENS = 1_000_000;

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

function contentToText(content: unknown): string {
	if (typeof content === 'string') return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => {
				if (typeof part === 'string') return part;
				if (part && typeof part === 'object' && 'text' in part && typeof (part as any).text === 'string') {
					return (part as any).text;
				}
				return '';
			})
			.filter(Boolean)
			.join('\n');
	}
	return '';
}

function parseJsonCandidates(text: string): unknown[] {
	const candidates: unknown[] = [];
	const trimmed = text.trim();
	if (!trimmed) return candidates;
	const rawCandidates = [trimmed];
	for (const match of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
		if (match[1]?.trim()) rawCandidates.push(match[1].trim());
	}
	const objectStart = trimmed.indexOf('{');
	const objectEnd = trimmed.lastIndexOf('}');
	if (objectStart !== -1 && objectEnd > objectStart) {
		rawCandidates.push(trimmed.slice(objectStart, objectEnd + 1));
	}
	const arrayStart = trimmed.indexOf('[');
	const arrayEnd = trimmed.lastIndexOf(']');
	if (arrayStart !== -1 && arrayEnd > arrayStart) {
		rawCandidates.push(trimmed.slice(arrayStart, arrayEnd + 1));
	}
	for (const candidate of rawCandidates) {
		try {
			const parsed = JSON.parse(candidate);
			if (parsed !== null && typeof parsed === 'object') candidates.push(parsed);
		} catch {
			// Ignore non-JSON text and try the next candidate.
		}
	}
	return candidates;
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

	private buildChatPayload(
		messages: ChatMessage[],
		options: ChatCompletionOptions,
		configModel: string,
		stream: boolean
	): Record<string, unknown> {
		const payload: Record<string, unknown> = {
			model: options.model || configModel,
			messages
		};
		if (options.temperature !== undefined) payload.temperature = options.temperature;
		if (options.maxTokens !== undefined) payload.max_tokens = options.maxTokens;
		if (options.tools && options.tools.length > 0) payload.tools = options.tools;
		if (options.reasoningEffort !== undefined) {
			payload.reasoning_effort = options.reasoningEffort;
		}
		if (stream) payload.stream = true;
		return payload;
	}

	private async fetchChatResponse(
		payload: Record<string, unknown>,
		config: { baseUrl: string; apiKey: string | null },
		timeoutMs = DEFAULT_TIMEOUT_MS
	): Promise<Response> {
		const makeHeaders = (): Record<string, string> => ({
			Accept: 'application/json',
			'Content-Type': 'application/json',
			...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {})
		});

		// Retry without optional fields that some OpenAI-compatible servers reject.
		for (let transportAttempt = 0; transportAttempt < 3; transportAttempt++) {
			let response: Response;
			try {
				response = await this.fetchFn(`${config.baseUrl}/chat/completions`, {
					method: 'POST',
					headers: makeHeaders(),
					body: JSON.stringify(payload),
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

			if (response.ok) return response;

			const text = await response.text();
			let body: any = null;
			if (text) {
				try {
					body = JSON.parse(text);
				} catch {
					// Ignore malformed error body.
				}
			}

			const providerMessage =
				body?.error?.message ?? body?.message ?? `AI provider returned HTTP ${response.status}`;
			const error = new AiProviderError(String(providerMessage).slice(0, 500), response.status);
			if (response.status === 400) {
				let adjusted = false;
				if ('reasoning_effort' in payload && /reasoning/i.test(error.message)) {
					delete payload.reasoning_effort;
					adjusted = true;
				} else if (
					typeof payload.max_tokens === 'number' &&
					payload.max_tokens > FALLBACK_MAX_TOKENS &&
					/(max[_ ]?tokens|max_completion_tokens|max.*output|output.*token|token.*limit|too large|exceed)/i.test(
						error.message
					)
				) {
					payload.max_tokens = FALLBACK_MAX_TOKENS;
					adjusted = true;
				}
				if (adjusted) continue;
			}
			throw error;
		}
		throw new AiProviderError('AI provider rejected the chat completion request');
	}

	async chatCompletion(messages: ChatMessage[], options: ChatCompletionOptions = {}): Promise<any> {
		const config = await this.requireConfig();
		const payload = this.buildChatPayload(messages, options, config.model, false);
		const response = await this.fetchChatResponse(payload, config, options.timeoutMs);
		const text = await response.text();
		let body: any = null;
		if (text) {
			try {
				body = JSON.parse(text);
			} catch {
				throw new AiProviderError('AI provider returned an invalid JSON response');
			}
		}
		if (body === null) {
			throw new AiProviderError('AI provider returned an empty response');
		}
		return body;
	}

	async chatCompletionStream(
		messages: ChatMessage[],
		options: ChatCompletionOptions = {},
		onProgress?: (event: ChatStreamProgressEvent) => void
	): Promise<any> {
		const config = await this.requireConfig();
		const payload = this.buildChatPayload(messages, options, config.model, true);
		const response = await this.fetchChatResponse(payload, config, options.timeoutMs);
		const contentType = response.headers.get('content-type') || '';

		if (!contentType.includes('text/event-stream')) {
			const text = await response.text();
			let body: any = null;
			if (text) {
				try {
					body = JSON.parse(text);
				} catch {
					throw new AiProviderError('AI provider returned an invalid JSON response');
				}
			}
			if (body === null) throw new AiProviderError('AI provider returned an empty response');
			const message = body?.choices?.[0]?.message;
			const reasoning = message?.reasoning ?? message?.thinking ?? message?.reasoning_content;
			if (typeof reasoning === 'string' && reasoning) {
				onProgress?.({ kind: 'reasoning', delta: reasoning });
			}
			const contentText = contentToText(message?.content);
			if (contentText) onProgress?.({ kind: 'content', delta: contentText });
			return body;
		}

		if (!response.body) {
			throw new AiProviderError('AI provider returned an empty stream');
		}

		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let buffer = '';
		let model = options.model || config.model;
		let finishReason: string | null = null;
		let content = '';
		let reasoning = '';
		const toolCalls = new Map<number, ToolCall>();

		const handleLine = (line: string) => {
			const trimmed = line.trim();
			if (!trimmed.startsWith('data:')) return;
			const data = trimmed.slice(5).trim();
			if (!data || data === '[DONE]') return;
			let chunk: any;
			try {
				chunk = JSON.parse(data);
			} catch {
				return;
			}
			if (chunk?.error) {
				const message = chunk.error?.message ?? chunk.error;
				throw new AiProviderError(String(message).slice(0, 500));
			}
			if (typeof chunk.model === 'string' && chunk.model) model = chunk.model;
			const choice = chunk.choices?.[0];
			if (!choice) return;
			if (choice.finish_reason) finishReason = choice.finish_reason;
			const delta = choice.delta ?? choice.message ?? {};

			const reasoningDelta =
				delta.reasoning ?? delta.thinking ?? delta.reasoning_content;
			if (typeof reasoningDelta === 'string' && reasoningDelta.length > 0) {
				reasoning += reasoningDelta;
				onProgress?.({ kind: 'reasoning', delta: reasoningDelta });
			}

			const contentDelta = contentToText(delta.content);
			if (contentDelta.length > 0) {
				content += contentDelta;
				onProgress?.({ kind: 'content', delta: contentDelta });
			}

			if (Array.isArray(delta.tool_calls)) {
				for (const call of delta.tool_calls) {
					const index = typeof call.index === 'number' ? call.index : 0;
					let existing = toolCalls.get(index);
					if (!existing) {
						existing = {
							id: call.id || `call_${index}`,
							type: 'function',
							function: { name: '', arguments: '' }
						};
						toolCalls.set(index, existing);
					}
					if (typeof call.id === 'string' && call.id) existing.id = call.id;
					const nameDelta = typeof call.function?.name === 'string' ? call.function.name : '';
					if (nameDelta) {
						if (!existing.function.name) existing.function.name = nameDelta;
						else if (!existing.function.name.endsWith(nameDelta)) {
							existing.function.name += nameDelta;
						}
					}
					const argsDelta =
						typeof call.function?.arguments === 'string' ? call.function.arguments : '';
					if (argsDelta) {
						existing.function.arguments += argsDelta;
						onProgress?.({
							kind: 'tool',
							delta: argsDelta,
							...(existing.function.name ? { toolName: existing.function.name } : {})
						});
					}
				}
			}
		};

		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				let newlineIndex: number;
				while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
					let line = buffer.slice(0, newlineIndex);
					buffer = buffer.slice(newlineIndex + 1);
					if (line.endsWith('\r')) line = line.slice(0, -1);
					handleLine(line);
				}
			}
			buffer += decoder.decode();
			if (buffer.trim()) handleLine(buffer);
		} catch (error) {
			if (error instanceof AiProviderError) throw error;
			if (
				error instanceof Error &&
				(error.name === 'TimeoutError' || error.name === 'AbortError')
			) {
				throw new AiProviderError('AI request timed out');
			}
			throw new AiProviderError('Could not read AI provider stream');
		} finally {
			reader.releaseLock();
		}

		return {
			model,
			choices: [
				{
					finish_reason: finishReason,
					message: {
						role: 'assistant',
						content: content || null,
						...(reasoning ? { reasoning } : {}),
						...(toolCalls.size > 0
							? {
									tool_calls: Array.from(toolCalls.entries())
										.sort((a, b) => a[0] - b[0])
										.map(([, call]) => call)
								}
							: {})
					}
				}
			]
		};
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
		let currentMaxTokens = options.maxTokens;

		for (let attempt = 0; attempt <= maxRetries; attempt++) {
			let response: any;
			const chatOptions: ChatCompletionOptions = {
				model,
				temperature: options.temperature,
				maxTokens: currentMaxTokens,
				timeoutMs: options.timeoutMs,
				tools: [options.tool],
				...(options.reasoningEffort !== undefined
					? { reasoningEffort: options.reasoningEffort }
					: {})
			};
			try {
				response = options.onProgress
					? await this.chatCompletionStream(messages, chatOptions, (event) =>
							options.onProgress!({ attempt, ...event })
						)
					: await this.chatCompletion(messages, chatOptions);
			} catch (error) {
				mapCapabilityError(error, options.capability ?? 'tools');
			}

			const assistantMessage = response?.choices?.[0]?.message;
			const finishReason = response?.choices?.[0]?.finish_reason;
			const toolCalls: ToolCall[] = Array.isArray(assistantMessage?.tool_calls)
				? assistantMessage.tool_calls
				: [];
			const toolCall = toolCalls.find(
				(call) => call?.function?.name === options.tool.function.name
			);
			let missingToolCall = false;

			if (!toolCall) {
				// Some providers occasionally return valid JSON in message content instead of a tool call.
				// Salvage it when it already matches the expected schema.
				const contentText = contentToText(assistantMessage?.content);
				for (const candidate of parseJsonCandidates(contentText)) {
					const validation = options.schema.safeParse(candidate);
					if (validation.success) {
						return { data: validation.data, model: response?.model || model };
					}
					if (Array.isArray(candidate)) {
						// Some models omit the wrapper object when returning array-shaped results.
						for (const key of ['transactions', 'receipts', 'results']) {
							const wrappedValidation = options.schema.safeParse({ [key]: candidate });
							if (wrappedValidation.success) {
								return { data: wrappedValidation.data, model: response?.model || model };
							}
						}
					}
				}
				missingToolCall = true;
				lastError = `Expected tool call '${options.tool.function.name}' but none was returned${
					finishReason ? ` (finish_reason: ${finishReason})` : ''
				}`;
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
				if (finishReason === 'length' && currentMaxTokens !== undefined) {
					currentMaxTokens = Math.min(currentMaxTokens * 2, MAX_ESCALATED_MAX_TOKENS);
				}
				messages.push({
					role: 'assistant',
					content: assistantMessage?.content ?? null,
					...(assistantMessage?.tool_calls ? { tool_calls: assistantMessage.tool_calls } : {})
				});
				messages.push({
					role: 'user',
					content: missingToolCall
						? `Your previous response did not call the required tool '${options.tool.function.name}'. Do not reply with prose, markdown, or raw JSON. Call '${options.tool.function.name}' now with valid JSON arguments matching the schema.`
						: `Your previous response was invalid: ${lastError}. Call the tool '${options.tool.function.name}' with valid JSON arguments matching the schema.`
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
