import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as extractStatement } from '../../src/routes/api/transactions/import/pdf/extract/+server';
import { POST as extractStatementStream } from '../../src/routes/api/transactions/import/pdf/extract/stream/+server';
import { POST as commitStatement } from '../../src/routes/api/transactions/import/pdf/commit/+server';
import { AiSettingsRepository } from '../../src/lib/server/repositories/ai-settings';
import { ReceiptRepository } from '../../src/lib/server/repositories/receipts';
import { TransactionRepository } from '../../src/lib/server/repositories/transactions';
import { callHandler, readJson } from '../helpers/api';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { createTestPdf } from '../helpers/pdf';
import { seedAccount, seedCategory, seedTag, seedTransaction } from '../helpers/seed';

const statementPdf = createTestPdf(['Bank Statement Page 1', 'Bank Statement Page 2']);

function statementTransaction(overrides: Record<string, any> = {}) {
	return {
		transaction_date: '2025-01-15',
		counterparty: 'Uber',
		amount_cents: -1234,
		receipt_currency: null,
		receipt_total_cents: null,
		reference: null,
		memo: null,
		description: 'Ride',
		category_name: null,
		confidence: 0.9,
		...overrides
	};
}

function toolResponse(transactions: any[], model = 'vision-model') {
	return new Response(
		JSON.stringify({
			model,
			choices: [
				{
					message: {
						role: 'assistant',
						content: null,
						tool_calls: [
							{
								id: 'call_1',
								type: 'function',
								function: {
									name: 'submit_statement_extraction',
									arguments: JSON.stringify({ transactions })
								}
							}
						]
					}
				}
			]
		}),
		{ status: 200, headers: { 'Content-Type': 'application/json' } }
	);
}

describe('PDF statement import API', () => {
	let testDb: TestDatabase;
	let accountId: number;

	beforeEach(async () => {
		testDb = createTestDb();
		accountId = (await seedAccount(testDb.db, { name: 'Checking', currency: 'USD' })).id!;
	});

	afterEach(() => {
		testDb.close();
		vi.unstubAllGlobals();
	});

	async function enableAi() {
		await new AiSettingsRepository(testDb.db).update({
			enabled: true,
			base_url: 'https://ollama.com/v1',
			model: 'vision-model'
		});
	}

	function statementFile() {
		return new File([statementPdf as unknown as BlobPart], 'statement.pdf', {
			type: 'application/pdf'
		});
	}

	function extractForm(file?: File, id: string | number = accountId) {
		const form = new FormData();
		form.append('accountId', String(id));
		if (file) form.append('file', file);
		return form;
	}

	it('extracts statement transactions and returns existing and receipt matches', async () => {
		await enableAi();
		await seedTransaction(testDb.db, accountId, {
			transaction_date: new Date('2025-01-15T00:00:00Z'),
			counterparty: 'Uber',
			total_cents: 1234
		});
		const receiptRepo = new ReceiptRepository(testDb.db);
		const receipt = await receiptRepo.create({
			filename: 'uber.png',
			file_path: '/tmp/uber.png',
			mime_type: 'image/png',
			file_size: 20,
			status: 'analyzed'
		});
		await receiptRepo.createItems(receipt.id, [
			{
				extracted_json: JSON.stringify({
					merchant: 'Uber',
					date: '2025-01-15',
					total_cents: 1234,
					currency: 'USD',
					line_items: [{ description: 'Ride', amount_cents: 1234 }],
					tip_cents: null,
					tax_cents: null,
					payment_last4: null,
					reference: null,
					confidence: 0.9
				}),
				matches_json: '[]'
			}
		]);

		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(
				toolResponse([
					statementTransaction(),
					statementTransaction({
						transaction_date: '2025-01-16',
						counterparty: 'OXXO',
						amount_cents: -1000,
						receipt_currency: 'MXN',
						receipt_total_cents: 20000,
						description: 'Snacks'
					})
				])
			)
		);

		const response = await callHandler({
			handler: extractStatement,
			db: testDb.db,
			method: 'POST',
			body: extractForm(statementFile())
		});
		expect(response.status).toBe(200);
		const body = await readJson(response);
		expect(body.data.model).toBe('vision-model');
		expect(body.data.summary).toEqual({
			total_transactions: 2,
			rows_with_existing_matches: 1,
			rows_with_high_confidence_existing_matches: 1,
			rows_with_receipt_matches: 1
		});
		expect(body.data.rows).toHaveLength(2);
		const [matchedRow, foreignRow] = body.data.rows;
		expect(matchedRow).toMatchObject({
			index: 0,
			row_number: 1,
			suggested_skip: true,
			transaction: { counterparty: 'Uber', amount_cents: -1234 }
		});
		expect(matchedRow.existing_matches).toHaveLength(1);
		expect(matchedRow.existing_matches[0]).toMatchObject({
			score: 95,
			confidence: 'high',
			transaction: { counterparty: 'Uber', total_cents: 1234 }
		});
		expect(matchedRow.likely_receipt_matches).toHaveLength(1);
		expect(matchedRow.likely_receipt_matches[0]).toMatchObject({
			receipt_id: receipt.id,
			receipt_filename: 'uber.png'
		});
		expect(foreignRow).toMatchObject({
			index: 1,
			row_number: 2,
			suggested_skip: false,
			existing_matches: [],
			likely_receipt_matches: [],
			transaction: {
				counterparty: 'OXXO',
				amount_cents: -1000,
				receipt_currency: 'MXN',
				receipt_total_cents: 20000,
				exchange_rate_thousandths: 20000
			}
		});

		const fetchMock = vi.mocked(globalThis.fetch);
		const payload = JSON.parse(fetchMock.mock.calls[0][1]!.body as string);
		expect(payload.tools[0].function.name).toBe('submit_statement_extraction');
		expect(payload.reasoning_effort).toBe('none');
		expect(payload.max_tokens).toBe(250_000);
		expect(payload.messages[1].content[0].text).toContain('Checking');
		expect(payload.messages[1].content[1].image_url.url).toMatch(/^data:image\/png;base64,/);
	});

	it('streams extraction status, live model tokens, and the final preview result', async () => {
		await enableAi();
		const encoder = new TextEncoder();
		const args = JSON.stringify({ transactions: [statementTransaction()] });
		const sse = [
			`data: ${JSON.stringify({ model: 'vision-model', choices: [{ delta: { reasoning: 'Looking at the statement. ' } }] })}\n\n`,
			`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'submit_statement_extraction', arguments: args } }] }, finish_reason: 'tool_calls' }] })}\n\n`,
			'data: [DONE]\n\n'
		];
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(
				new Response(
					new ReadableStream({
						start(controller) {
							for (const chunk of sse) controller.enqueue(encoder.encode(chunk));
							controller.close();
						}
					}),
					{ status: 200, headers: { 'Content-Type': 'text/event-stream' } }
				)
			)
		);

		const response = await callHandler({
			handler: extractStatementStream,
			db: testDb.db,
			method: 'POST',
			body: extractForm(statementFile())
		});
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toContain('text/event-stream');
		const text = await response.text();
		const events = text
			.split('\n\n')
			.map((block) =>
				block
					.split('\n')
					.filter((line) => line.startsWith('data:'))
					.map((line) => line.slice(5).trim())
					.join('\n')
			)
			.filter(Boolean)
			.map((raw) => JSON.parse(raw));
		expect(events.some((event) => event.type === 'status' && /Rendering/.test(event.message))).toBe(true);
		expect(events.some((event) => event.type === 'token' && event.kind === 'reasoning')).toBe(true);
		expect(events.some((event) => event.type === 'token' && event.kind === 'tool')).toBe(true);
		const resultEvent = events.find((event) => event.type === 'result');
		expect(resultEvent.data).toMatchObject({
			model: 'vision-model',
			summary: {
				total_transactions: 1,
				rows_with_existing_matches: 0,
				rows_with_receipt_matches: 0
			}
		});
		expect(resultEvent.data.rows[0].transaction.counterparty).toBe('Uber');
	});

	it('streams extraction errors as SSE error events', async () => {
		const response = await callHandler({
			handler: extractStatementStream,
			db: testDb.db,
			method: 'POST',
			body: extractForm(
				new File(['%PDF-1.4 broken'], 'statement.pdf', { type: 'application/pdf' })
			)
		});
		expect(response.status).toBe(200);
		const text = await response.text();
		expect(text).toContain('"type":"error"');
		expect(text).toContain('INVALID_STATEMENT');
	});

	it('validates streaming requests and streams provider errors', async () => {
		const invalidId = await callHandler({
			handler: extractStatementStream,
			db: testDb.db,
			method: 'POST',
			body: extractForm(statementFile(), 'bad')
		});
		expect(invalidId.status).toBe(400);

		const noFile = await callHandler({
			handler: extractStatementStream,
			db: testDb.db,
			method: 'POST',
			body: extractForm()
		});
		expect(noFile.status).toBe(400);

		const badType = await callHandler({
			handler: extractStatementStream,
			db: testDb.db,
			method: 'POST',
			body: extractForm(new File(['text'], 'statement.txt', { type: 'text/plain' }))
		});
		expect(badType.status).toBe(400);

		const missingAccount = await callHandler({
			handler: extractStatementStream,
			db: testDb.db,
			method: 'POST',
			body: extractForm(statementFile(), 99999)
		});
		expect(missingAccount.status).toBe(404);

		const dbFailure = await callHandler({
			handler: extractStatementStream,
			db: null,
			method: 'POST',
			body: extractForm(statementFile())
		});
		expect(dbFailure.status).toBe(500);

		await enableAi();
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(
				new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429 })
			)
		);
		const providerFailure = await callHandler({
			handler: extractStatementStream,
			db: testDb.db,
			method: 'POST',
			body: extractForm(statementFile())
		});
		expect(providerFailure.status).toBe(200);
		const text = await providerFailure.text();
		expect(text).toContain('AI_PROVIDER_ERROR');
	});

	it('validates uploads, accounts, and maps extraction errors', async () => {
		const noFile = await callHandler({
			handler: extractStatement,
			db: testDb.db,
			method: 'POST',
			body: extractForm()
		});
		expect(noFile.status).toBe(400);

		const badId = await callHandler({
			handler: extractStatement,
			db: testDb.db,
			method: 'POST',
			body: extractForm(statementFile(), 'bad')
		});
		expect(badId.status).toBe(400);

		const badType = await callHandler({
			handler: extractStatement,
			db: testDb.db,
			method: 'POST',
			body: extractForm(new File(['text'], 'statement.txt', { type: 'text/plain' }))
		});
		expect(badType.status).toBe(400);
		expect((await readJson(badType)).error.message).toContain('Only PDF');

		const missingAccount = await callHandler({
			handler: extractStatement,
			db: testDb.db,
			method: 'POST',
			body: extractForm(statementFile(), 99999)
		});
		expect(missingAccount.status).toBe(404);

		const invalidPdf = await callHandler({
			handler: extractStatement,
			db: testDb.db,
			method: 'POST',
			body: extractForm(new File(['%PDF-1.4 broken'], 'statement.pdf', { type: 'application/pdf' }))
		});
		expect(invalidPdf.status).toBe(400);
		expect((await readJson(invalidPdf)).error.code).toBe('INVALID_STATEMENT');

		const disabledAi = await callHandler({
			handler: extractStatement,
			db: testDb.db,
			method: 'POST',
			body: extractForm(statementFile())
		});
		expect(disabledAi.status).toBe(400);
		expect((await readJson(disabledAi)).error.code).toBe('AI_NOT_CONFIGURED');

		await enableAi();
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(
				new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429 })
			)
		);
		const provider = await callHandler({
			handler: extractStatement,
			db: testDb.db,
			method: 'POST',
			body: extractForm(statementFile())
		});
		expect(provider.status).toBe(502);
		expect((await readJson(provider)).error.code).toBe('AI_PROVIDER_ERROR');

		vi.stubGlobal(
			'fetch',
			vi.fn().mockImplementation(async () =>
				new Response(JSON.stringify({ choices: [{ message: { content: 'no tool' } }] }))
			)
		);
		const invalidResponse = await callHandler({
			handler: extractStatement,
			db: testDb.db,
			method: 'POST',
			body: extractForm(statementFile())
		});
		expect(invalidResponse.status).toBe(502);
		expect((await readJson(invalidResponse)).error.code).toBe('AI_INVALID_RESPONSE');

		const dbFailure = await callHandler({
			handler: extractStatement,
			db: null,
			method: 'POST',
			body: extractForm(statementFile())
		});
		expect(dbFailure.status).toBe(500);
	});

	it('commits selected statement transactions using the shared import pipeline', async () => {
		const food = await seedCategory(testDb.db, { name: 'Food' });
		const work = await seedTag(testDb.db, { name: 'work' });
		const history = await seedTransaction(testDb.db, accountId, {
			transaction_date: new Date('2025-01-02T00:00:00Z'),
			counterparty: 'Coffee Shop',
			total_cents: 450,
			category_id: food.id!
		});
		await new TransactionRepository(testDb.db).addTag(history.id!, work.id!);
		const receiptRepo = new ReceiptRepository(testDb.db);
		const receipt = await receiptRepo.create({
			filename: 'oxxo.png',
			file_path: '/tmp/oxxo.png',
			mime_type: 'image/png',
			file_size: 20,
			status: 'analyzed'
		});
		await receiptRepo.createItems(receipt.id, [
			{
				extracted_json: JSON.stringify({
					merchant: 'OXXO',
					date: '2025-01-16',
					total_cents: 20000,
					currency: 'MXN',
					line_items: [],
					tip_cents: null,
					tax_cents: null,
					payment_last4: null,
					reference: null,
					confidence: 0.9
				}),
				matches_json: '[]'
			}
		]);

		const response = await callHandler({
			handler: commitStatement,
			db: testDb.db,
			method: 'POST',
			body: {
				accountId,
				enrichWithAi: false,
				transactions: [
					statementTransaction({
						transaction_date: '2025-01-16',
						counterparty: 'OXXO',
						amount_cents: -1000,
						receipt_currency: 'MXN',
						receipt_total_cents: 20000,
						category_name: 'Food',
						reference: 'REF-1',
						memo: 'Snacks',
						description: 'Store purchase'
					}),
					statementTransaction({
						transaction_date: '2025-01-17',
						counterparty: 'Coffee Shop',
						amount_cents: -500,
						description: 'Latte'
					})
				]
			}
		});
		expect(response.status).toBe(200);
		const body = await readJson(response);
		expect(body.data).toMatchObject({
			success: 2,
			failed: 0,
			queued: 0,
			matchedRows: 1
		});
		expect(body.data.likelyMatches).toHaveLength(1);
		expect(body.data.likelyMatches[0]).toMatchObject({
			transactionId: body.data.transactionIds[0],
			counterparty: 'OXXO',
			amountCents: -1000,
			currency: 'USD'
		});

		const { items } = await new TransactionRepository(testDb.db).findAll({ limit: 10 });
		const foreign = items.find((tx) => tx.counterparty === 'OXXO')!;
		expect(foreign).toMatchObject({
			account_id: accountId,
			total_cents: -1000,
			receipt_currency: 'MXN',
			receipt_total_cents: 20000,
			exchange_rate_thousandths: 20000,
			reference: 'REF-1',
			memo: 'Snacks',
			status: 'posted'
		});
		expect(foreign.lines[0]).toMatchObject({
			category_id: food.id,
			description: 'Store purchase',
			amount_cents: 20000
		});
		const coffee = items.find(
			(tx) => tx.counterparty === 'Coffee Shop' && tx.transaction_date.getUTCFullYear() === 2025 && tx.transaction_date.getUTCDate() === 17
		)!;
		expect(coffee).toMatchObject({
			total_cents: -500,
			receipt_currency: '',
			receipt_total_cents: null,
			exchange_rate_thousandths: null
		});
		expect(coffee.lines[0].category_id).toBe(food.id);
		expect(coffee.tags?.map((tag) => tag.id)).toEqual([work.id]);

		const refreshed = await receiptRepo.findItems(receipt.id);
		expect(JSON.parse(refreshed[0].matches_json!)).not.toEqual([]);
	});

	it('validates commit payloads, account existence, and handles DB failures', async () => {
		const invalid = await callHandler({
			handler: commitStatement,
			db: testDb.db,
			method: 'POST',
			body: { accountId, transactions: [] }
		});
		expect(invalid.status).toBe(400);
		expect((await readJson(invalid)).error.message).toBe('Invalid statement import data');

		const missingAccount = await callHandler({
			handler: commitStatement,
			db: testDb.db,
			method: 'POST',
			body: { accountId: 99999, transactions: [statementTransaction()] }
		});
		expect(missingAccount.status).toBe(404);
		expect((await readJson(missingAccount)).error.message).toBe('Account not found');

		const failure = await callHandler({
			handler: commitStatement,
			db: null,
			method: 'POST',
			body: { accountId, transactions: [statementTransaction()] }
		});
		expect(failure.status).toBe(500);
		expect((await readJson(failure)).error.message).toBe(
			'Failed to import statement transactions'
		);
	});
});
