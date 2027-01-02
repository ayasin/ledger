import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	AiConfigError,
	AiProviderError,
	AiService,
	StructuredOutputError,
	type ChatMessage
} from '../../src/lib/server/services/ai';
import { AiSettingsService } from '../../src/lib/server/services/ai-settings';
import type { ToolDefinition } from '../../src/lib/server/services/ai';
import { z } from 'zod';
import { createTestDb, type TestDatabase } from '../helpers/db';

const tool: ToolDefinition = {
	type: 'function',
	function: {
		name: 'submit_result',
		description: 'Submit result',
		parameters: {
			type: 'object',
			properties: { answer: { type: 'string' } },
			required: ['answer']
		}
	}
};

const schema = z.object({ answer: z.string() });

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json' }
	});
}

describe('AiService tool calling and structured output', () => {
	let testDb: TestDatabase;
	let settings: AiSettingsService;
	let fetchMock: ReturnType<typeof vi.fn>;
	let service: AiService;

	beforeEach(async () => {
		testDb = createTestDb();
		settings = new AiSettingsService(testDb.db);
		await settings.updateSettings({
			enabled: true,
			baseUrl: 'https://ollama.com/v1',
			model: 'deepseek-v4.1-flash:1214'
		});
		fetchMock = vi.fn();
		service = new AiService(testDb.db, fetchMock as unknown as typeof fetch);
	});

	afterEach(() => {
		testDb.close();
	});

	it('returns validated tool-call output and sends tools/vision content', async () => {
		fetchMock.mockResolvedValue(
			jsonResponse({
				model: 'deepseek-v4.1-flash:1214',
				choices: [
					{
						message: {
							role: 'assistant',
							content: null,
							tool_calls: [
								{
									id: 'call_1',
									type: 'function',
									function: { name: 'submit_result', arguments: '{"answer":"ok"}' }
								}
							]
						}
					}
				]
			})
		);
		const result = await service.requestStructured({
			systemPrompt: 'system prompt',
			userContent: [
				{ type: 'text', text: 'look' },
				{ type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } }
			],
			tool,
			schema,
			capability: 'vision'
		});
		expect(result).toEqual({ data: { answer: 'ok' }, model: 'deepseek-v4.1-flash:1214' });
		const [, init] = fetchMock.mock.calls[0];
		const payload = JSON.parse(init.body);
		expect(payload.model).toBe('deepseek-v4.1-flash:1214');
		expect(payload.tools).toEqual([tool]);
		expect(payload.messages[0]).toEqual({ role: 'system', content: 'system prompt' });
		expect(payload.messages[1].content).toEqual([
			{ type: 'text', text: 'look' },
			{ type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } }
		]);
	});

	it('passes tools through chatCompletion and falls back to configured model', async () => {
		fetchMock.mockResolvedValue(
			jsonResponse({
				choices: [
					{
						message: {
							role: 'assistant',
							content: null,
							tool_calls: [
								{
									id: 'call_1',
									type: 'function',
									function: { name: 'submit_result', arguments: '{"answer":"x"}' }
								}
							]
						}
					}
				]
			})
		);
		const result = await service.requestStructured({
			systemPrompt: 's',
			userContent: 'u',
			tool,
			schema
		});
		expect(result.model).toBe('deepseek-v4.1-flash:1214');
		const payload = JSON.parse(fetchMock.mock.calls[0][1].body);
		expect(payload.tools).toEqual([tool]);

		fetchMock.mockResolvedValue(jsonResponse({ choices: [{ message: { content: 'plain' } }] }));
		const messages: ChatMessage[] = [{ role: 'user', content: 'hello' }];
		await service.chatCompletion(messages, { tools: [tool], maxTokens: 10, temperature: 0.2 });
		const chatPayload = JSON.parse(fetchMock.mock.calls[1][1].body);
		expect(chatPayload).toMatchObject({
			messages,
			tools: [tool],
			max_tokens: 10,
			temperature: 0.2
		});
	});

	it('retries invalid JSON, invalid schema, and missing tool calls once', async () => {
		fetchMock
			.mockResolvedValueOnce(
				jsonResponse({
					choices: [
						{
							message: {
								role: 'assistant',
								content: 'oops',
								tool_calls: [{ id: '1', type: 'function', function: { name: 'submit_result', arguments: '{bad' } }]
							}
						}
					]
				})
			)
			.mockResolvedValueOnce(
				jsonResponse({
					choices: [
						{
							message: {
								role: 'assistant',
								content: null,
								tool_calls: [
									{ id: '2', type: 'function', function: { name: 'submit_result', arguments: '{"answer":123}' } }
								]
							}
						}
					]
				})
			);
		await expect(
			service.requestStructured({ systemPrompt: 's', userContent: 'u', tool, schema, maxRetries: 1 })
		).rejects.toThrow(StructuredOutputError);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		const secondPayload = JSON.parse(fetchMock.mock.calls[1][1].body);
		expect(JSON.stringify(secondPayload.messages)).toContain('previous response was invalid');

		fetchMock.mockReset();
		fetchMock
			.mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: 'no tool' } }] }))
			.mockResolvedValue(
				jsonResponse({
					choices: [
						{
							message: {
								role: 'assistant',
								content: null,
								tool_calls: [
									{ id: '3', type: 'function', function: { name: 'submit_result', arguments: '{"answer":"fixed"}' } }
								]
							}
						}
					]
				})
			);
		const retried = await service.requestStructured({
			systemPrompt: 's',
			userContent: 'u',
			tool,
			schema
		});
		expect(retried.data).toEqual({ answer: 'fixed' });
		const retryPayload = JSON.parse(fetchMock.mock.calls[1][1].body);
		expect(retryPayload.messages.some((m: any) => m.role === 'user' && String(m.content).includes('no tool'))).toBe(false);
	});

	it('salvages valid JSON returned in message content without a tool call', async () => {
		fetchMock.mockResolvedValueOnce(
			jsonResponse({
				choices: [
					{
						message: {
							role: 'assistant',
							content: 'Here you go:\n```json\n{"answer":"from-fence"}\n```'
						}
					}
				]
			})
		);
		const fenced = await service.requestStructured({
			systemPrompt: 's',
			userContent: 'u',
			tool,
			schema
		});
		expect(fenced).toEqual({ data: { answer: 'from-fence' }, model: 'deepseek-v4.1-flash:1214' });
		expect(fetchMock).toHaveBeenCalledTimes(1);

		const arraySchema = z.object({ transactions: z.array(z.object({ id: z.number() })) });
		fetchMock.mockResolvedValueOnce(
			jsonResponse({
				choices: [
					{
						message: {
							role: 'assistant',
							content: [
								{ type: 'text', text: 'extracted:' },
								{ type: 'text', text: '[{"id":1},{"id":2}]' }
							]
						}
					}
				]
			})
		);
		const wrapped = await service.requestStructured({
			systemPrompt: 's',
			userContent: 'u',
			tool: {
				...tool,
				function: { ...tool.function, name: 'submit_statement_extraction' }
			},
			schema: arraySchema
		});
		expect(wrapped.data).toEqual({ transactions: [{ id: 1 }, { id: 2 }] });
	});

	it('streams reasoning, content, and tool-call deltas into structured output', async () => {
		const encoder = new TextEncoder();
		const sse = [
			'data: {"model":"stream-model","choices":[{"delta":{"reasoning":"thinking "}}]}\n\n',
			'data: {"choices":[{"delta":{"reasoning_content":"more"}}]}\n\n',
			'data: {"choices":[{"delta":{"content":"working"}}]}\n\n',
			'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"submit_result","arguments":"{\\"ans"}}]}}]}\n\n',
			'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"wer\\":\\"ok\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
			'data: [DONE]\n\n'
		];
		fetchMock.mockResolvedValue(
			new Response(
				new ReadableStream({
					start(controller) {
						for (const chunk of sse) controller.enqueue(encoder.encode(chunk));
						controller.close();
					}
				}),
				{ status: 200, headers: { 'Content-Type': 'text/event-stream' } }
			)
		);
		const events: any[] = [];
		const result = await service.requestStructured({
			systemPrompt: 's',
			userContent: 'u',
			tool,
			schema,
			maxTokens: 250_000,
			onProgress: (event) => events.push(event)
		});
		expect(result).toEqual({ data: { answer: 'ok' }, model: 'stream-model' });
		expect(events).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ attempt: 0, kind: 'reasoning', delta: 'thinking ' }),
				expect.objectContaining({ attempt: 0, kind: 'reasoning', delta: 'more' }),
				expect.objectContaining({ attempt: 0, kind: 'content', delta: 'working' }),
				expect.objectContaining({ attempt: 0, kind: 'tool', toolName: 'submit_result' })
			])
		);
		const payload = JSON.parse(fetchMock.mock.calls[0][1].body);
		expect(payload.stream).toBe(true);
		expect(payload.max_tokens).toBe(250_000);
	});

	it('emits progress for non-streaming JSON fallback and maps streamed error chunks', async () => {
		fetchMock.mockResolvedValueOnce(
			jsonResponse({
				choices: [
					{
						message: {
							role: 'assistant',
							reasoning: 'thinking',
							content: 'content',
							tool_calls: [
								{
									id: 'call_1',
									type: 'function',
									function: { name: 'submit_result', arguments: '{"answer":"json"}' }
								}
							]
						}
					}
				]
			})
		);
		const events: any[] = [];
		const result = await service.requestStructured({
			systemPrompt: 's',
			userContent: 'u',
			tool,
			schema,
			onProgress: (event) => events.push(event)
		});
		expect(result.data).toEqual({ answer: 'json' });
		expect(events).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ kind: 'reasoning', delta: 'thinking' }),
				expect.objectContaining({ kind: 'content', delta: 'content' })
			])
		);

		const encoder = new TextEncoder();
		const sse = 'data: notjson\n\ndata: {"error":{"message":"stream failed"}}\n\n';
		fetchMock.mockResolvedValueOnce(
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(encoder.encode(sse));
						controller.close();
					}
				}),
				{ status: 200, headers: { 'Content-Type': 'text/event-stream' } }
			)
		);
		await expect(
			service.requestStructured({
				systemPrompt: 's',
				userContent: 'u',
				tool,
				schema,
				onProgress: () => {}
			})
		).rejects.toThrow('stream failed');
	});

	it('increases max_tokens on retry when the provider stops for length', async () => {
		fetchMock
			.mockResolvedValueOnce(
				jsonResponse({
					choices: [
						{
							finish_reason: 'length',
							message: { role: 'assistant', content: 'thinking...' }
						}
					]
				})
			)
			.mockResolvedValueOnce(
				jsonResponse({
					choices: [
						{
							finish_reason: 'tool_calls',
							message: {
								role: 'assistant',
								content: null,
								tool_calls: [
									{
										id: 'call_1',
										type: 'function',
										function: { name: 'submit_result', arguments: '{"answer":"ok"}' }
									}
								]
							}
						}
					]
				})
			);
		const result = await service.requestStructured({
			systemPrompt: 's',
			userContent: 'u',
			tool,
			schema,
			maxTokens: 12000
		});
		expect(result.data).toEqual({ answer: 'ok' });
		expect(JSON.parse(fetchMock.mock.calls[0][1].body).max_tokens).toBe(12000);
		expect(JSON.parse(fetchMock.mock.calls[1][1].body).max_tokens).toBe(24000);
	});

	it('falls back to a supported max_tokens value if the provider rejects the requested cap', async () => {
		fetchMock
			.mockResolvedValueOnce(
				jsonResponse({ error: { message: 'max_tokens exceeds maximum output tokens' } }, 400)
			)
			.mockResolvedValueOnce(
				jsonResponse({
					choices: [
						{
							message: {
								role: 'assistant',
								content: null,
								tool_calls: [
									{
										id: 'call_1',
										type: 'function',
										function: { name: 'submit_result', arguments: '{"answer":"ok"}' }
									}
								]
							}
						}
					]
				})
			);
		const result = await service.requestStructured({
			systemPrompt: 's',
			userContent: 'u',
			tool,
			schema,
			maxTokens: 250_000
		});
		expect(result.data).toEqual({ answer: 'ok' });
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(JSON.parse(fetchMock.mock.calls[0][1].body).max_tokens).toBe(250_000);
		expect(JSON.parse(fetchMock.mock.calls[1][1].body).max_tokens).toBe(131_072);
	});

	it('passes reasoning_effort and retries without it if the provider rejects it', async () => {
		fetchMock.mockResolvedValueOnce(
			jsonResponse({
				choices: [
					{
						message: {
							role: 'assistant',
							content: null,
							tool_calls: [
								{
									id: 'call_1',
									type: 'function',
									function: { name: 'submit_result', arguments: '{"answer":"ok"}' }
								}
							]
						}
					}
				]
			})
		);
		await service.requestStructured({
			systemPrompt: 's',
			userContent: 'u',
			tool,
			schema,
			reasoningEffort: 'none'
		});
		expect(JSON.parse(fetchMock.mock.calls[0][1].body).reasoning_effort).toBe('none');

		fetchMock.mockReset();
		fetchMock
			.mockResolvedValueOnce(
				jsonResponse({ error: { message: 'invalid reasoning value: "none"' } }, 400)
			)
			.mockResolvedValueOnce(
				jsonResponse({
					choices: [
						{
							message: {
								role: 'assistant',
								content: null,
								tool_calls: [
									{
										id: 'call_2',
										type: 'function',
										function: { name: 'submit_result', arguments: '{"answer":"fallback"}' }
									}
								]
							}
						}
					]
				})
			);
		const fallback = await service.requestStructured({
			systemPrompt: 's',
			userContent: 'u',
			tool,
			schema,
			reasoningEffort: 'none'
		});
		expect(fallback.data).toEqual({ answer: 'fallback' });
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(JSON.parse(fetchMock.mock.calls[1][1].body)).not.toHaveProperty('reasoning_effort');
	});

	it('maps provider capability errors to configuration errors', async () => {
		fetchMock.mockResolvedValue(
			jsonResponse({ error: { message: 'Model does not support image input' } }, 400)
		);
		await expect(
			service.requestStructured({
				systemPrompt: 's',
				userContent: [],
				tool,
				schema,
				capability: 'vision'
			})
		).rejects.toThrow(AiConfigError);

		fetchMock.mockResolvedValue(
			jsonResponse({ error: { message: 'tools are not supported by this model' } }, 400)
		);
		await expect(
			service.requestStructured({ systemPrompt: 's', userContent: 'u', tool, schema, capability: 'tools' })
		).rejects.toThrow(AiConfigError);

		fetchMock.mockResolvedValue(jsonResponse({ error: { message: 'rate limited' } }, 429));
		await expect(
			service.requestStructured({ systemPrompt: 's', userContent: 'u', tool, schema, capability: 'tools' })
		).rejects.toThrow(AiProviderError);

		fetchMock.mockResolvedValue(jsonResponse({ error: { message: 'image error' } }, 400));
		await expect(
			service.requestStructured({ systemPrompt: 's', userContent: 'u', tool, schema, capability: 'none' })
		).rejects.toThrow(AiProviderError);
	});
});
