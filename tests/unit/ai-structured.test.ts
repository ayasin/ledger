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
