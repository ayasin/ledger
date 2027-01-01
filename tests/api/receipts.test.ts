import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as listReceipts, POST as uploadReceipt } from '../../src/routes/api/receipts/+server';
import {
	DELETE as deleteReceipt,
	GET as getReceipt
} from '../../src/routes/api/receipts/[id]/+server';
import { GET as getReceiptFile } from '../../src/routes/api/receipts/[id]/file/+server';
import { POST as analyzeReceipt } from '../../src/routes/api/receipts/[id]/analyze/+server';
import { POST as confirmReceipt } from '../../src/routes/api/receipts/[id]/confirm/+server';
import { POST as createFromReceipt } from '../../src/routes/api/receipts/[id]/create-transaction/+server';
import { AiSettingsRepository } from '../../src/lib/server/repositories/ai-settings';
import { ReceiptRepository } from '../../src/lib/server/repositories/receipts';
import { ReceiptService } from '../../src/lib/server/services/receipts';
import { callHandler, readJson } from '../helpers/api';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { createTestPdf } from '../helpers/pdf';
import { seedAccount, seedTransaction } from '../helpers/seed';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const PDF = createTestPdf(['Receipt One', 'Receipt Two']);

describe('Receipts API', () => {
	let testDb: TestDatabase;
	let uploadDir: string;
	let originalUploadDir: string | undefined;

	beforeEach(() => {
		originalUploadDir = process.env.UPLOAD_DIR;
		uploadDir = mkdtempSync(join(tmpdir(), 'ledger-receipts-api-'));
		process.env.UPLOAD_DIR = uploadDir;
		testDb = createTestDb();
	});

	afterEach(() => {
		testDb.close();
		vi.unstubAllGlobals();
		if (originalUploadDir === undefined) delete process.env.UPLOAD_DIR;
		else process.env.UPLOAD_DIR = originalUploadDir;
		rmSync(uploadDir, { recursive: true, force: true });
	});

	async function uploadViaApi(filename = 'receipt.png', buffer: Buffer = PNG, mime = 'image/png') {
		const form = new FormData();
		form.append('file', new File([buffer as unknown as BlobPart], filename, { type: mime }));
		const response = await callHandler({
			handler: uploadReceipt,
			db: testDb.db,
			method: 'POST',
			url: 'http://localhost/api/receipts',
			body: form
		});
		return { response, body: await readJson(response) };
	}

	async function seedAnalyzedItem(receiptId: number, count = 1) {
		const repo = new ReceiptRepository(testDb.db);
		return repo.createItems(
			receiptId,
			Array.from({ length: count }, (_, index) => ({
				extracted_json: JSON.stringify({
					merchant: `Merchant ${index + 1}`,
					date: '2025-01-15',
					total_cents: 1234,
					currency: 'USD',
					line_items: [{ description: 'Item', amount_cents: 1234 }],
					tip_cents: null,
					tax_cents: null,
					payment_last4: null,
					reference: null,
					confidence: 0.9
				}),
				matches_json: '[]'
			}))
		);
	}

	it('uploads, lists, fetches, serves, and deletes receipts', async () => {
		const { response, body } = await uploadViaApi();
		expect(response.status).toBe(201);
		expect(body.data).toMatchObject({
			filename: 'receipt.png',
			mimeType: 'image/png',
			status: 'uploaded',
			items: []
		});
		const id = body.data.id;

		const pdfUpload = await uploadViaApi('bundle.pdf', PDF, 'application/pdf');
		expect(pdfUpload.response.status).toBe(201);
		expect(pdfUpload.body.data).toMatchObject({
			filename: 'bundle.pdf',
			mimeType: 'application/pdf',
			items: []
		});
		const pdfFileResponse = await callHandler({
			handler: getReceiptFile,
			db: testDb.db,
			params: { id: String(pdfUpload.body.data.id) }
		});
		expect(pdfFileResponse.headers.get('content-type')).toBe('application/pdf');
		expect(new Uint8Array(await pdfFileResponse.arrayBuffer())).toEqual(new Uint8Array(PDF));
		await callHandler({
			handler: deleteReceipt,
			db: testDb.db,
			params: { id: String(pdfUpload.body.data.id) },
			method: 'DELETE'
		});

		const list = await callHandler({
			handler: listReceipts,
			db: testDb.db,
			url: 'http://localhost/api/receipts?status=uploaded'
		});
		expect((await readJson(list)).data).toHaveLength(1);
		const badStatusList = await callHandler({ handler: listReceipts, db: testDb.db });
		expect(badStatusList.status).toBe(200);

		const detail = await callHandler({
			handler: getReceipt,
			db: testDb.db,
			params: { id: String(id) }
		});
		expect(detail.status).toBe(200);
		expect((await readJson(detail)).data.id).toBe(id);

		const invalidId = await callHandler({
			handler: getReceipt,
			db: testDb.db,
			params: { id: 'abc' }
		});
		expect(invalidId.status).toBe(400);
		const missing = await callHandler({
			handler: getReceipt,
			db: testDb.db,
			params: { id: '99999' }
		});
		expect(missing.status).toBe(404);

		const fileResponse = await callHandler({
			handler: getReceiptFile,
			db: testDb.db,
			params: { id: String(id) }
		});
		expect(fileResponse.status).toBe(200);
		expect(fileResponse.headers.get('content-type')).toBe('image/png');
		expect(fileResponse.headers.get('content-disposition')).toContain('receipt.png');
		expect(new Uint8Array(await fileResponse.arrayBuffer())).toEqual(new Uint8Array(PNG));
		const fileInvalid = await callHandler({
			handler: getReceiptFile,
			db: testDb.db,
			params: { id: 'abc' }
		});
		expect(fileInvalid.status).toBe(400);
		const fileMissing = await callHandler({
			handler: getReceiptFile,
			db: testDb.db,
			params: { id: '99999' }
		});
		expect(fileMissing.status).toBe(404);

		const deleteResponse = await callHandler({
			handler: deleteReceipt,
			db: testDb.db,
			params: { id: String(id) },
			method: 'DELETE'
		});
		expect(deleteResponse.status).toBe(200);
		const deleteMissing = await callHandler({
			handler: deleteReceipt,
			db: testDb.db,
			params: { id: String(id) },
			method: 'DELETE'
		});
		expect(deleteMissing.status).toBe(404);
		const deleteInvalid = await callHandler({
			handler: deleteReceipt,
			db: testDb.db,
			params: { id: 'abc' },
			method: 'DELETE'
		});
		expect(deleteInvalid.status).toBe(400);
	});

	it('rejects invalid uploads and handles DB errors', async () => {
		const noFile = new FormData();
		const noFileResponse = await callHandler({
			handler: uploadReceipt,
			db: testDb.db,
			method: 'POST',
			request: new Request('http://localhost/api/receipts', { method: 'POST', body: noFile })
		});
		expect(noFileResponse.status).toBe(400);

		const badType = new FormData();
		badType.append('file', new File([PNG], 'x.txt', { type: 'text/plain' }));
		const badTypeResponse = await callHandler({
			handler: uploadReceipt,
			db: testDb.db,
			method: 'POST',
			request: new Request('http://localhost/api/receipts', { method: 'POST', body: badType })
		});
		expect(badTypeResponse.status).toBe(400);

		const dbFailure = await callHandler({
			handler: listReceipts,
			db: null
		});
		expect(dbFailure.status).toBe(500);
	});

	it('analyzes receipts via the configured vision model', async () => {
		const { body } = await uploadViaApi();
		const id = body.data.id;
		await new AiSettingsRepository(testDb.db).update({
			enabled: true,
			base_url: 'https://ollama.com/v1',
			model: 'deepseek-v4.1-flash:1214'
		});
		const toolResponse = {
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
								function: {
									name: 'submit_receipt_extraction',
									arguments: JSON.stringify({
										receipts: [
											{
												merchant: 'Corner Store',
												date: '2025-01-15',
												total_cents: 1234,
												currency: 'USD',
												line_items: [{ description: 'Snacks', amount_cents: 1234 }],
												tip_cents: null,
												tax_cents: null,
												payment_last4: '4242',
												reference: null,
												confidence: 0.9
											}
										]
									})
								}
							}
						]
					}
				}
			]
		};
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(
				new Response(JSON.stringify(toolResponse), {
					status: 200,
					headers: { 'Content-Type': 'application/json' }
				})
			)
		);

		const response = await callHandler({
			handler: analyzeReceipt,
			db: testDb.db,
			params: { id: String(id) },
			method: 'POST'
		});
		expect(response.status).toBe(200);
		const analyzed = await readJson(response);
		expect(analyzed.data).toMatchObject({
			status: 'analyzed',
			items: [
				{
					index: 0,
					status: 'pending',
					extracted: { merchant: 'Corner Store', total_cents: 1234 },
					matches: []
				}
			]
		});
	});

	it('analyzes multi-receipt PDFs into multiple items and reports invalid PDFs', async () => {
		const { body } = await uploadViaApi('uber-batch.pdf', PDF, 'application/pdf');
		await new AiSettingsRepository(testDb.db).update({
			enabled: true,
			base_url: 'https://ollama.com/v1',
			model: 'vision-model'
		});
		const receiptBase = {
			date: '2025-01-15',
			currency: 'USD',
			line_items: [],
			tip_cents: null,
			tax_cents: null,
			payment_last4: null,
			reference: null,
			confidence: 0.9
		};
		const toolResponse = {
			model: 'vision-model',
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
									name: 'submit_receipt_extraction',
									arguments: JSON.stringify({
										receipts: [
											{ ...receiptBase, merchant: 'Uber Trip 1', total_cents: 1000 },
											{ ...receiptBase, merchant: 'Uber Trip 2', total_cents: 2000 }
										]
									})
								}
							}
						]
					}
				}
			]
		};
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(
				new Response(JSON.stringify(toolResponse), {
					status: 200,
					headers: { 'Content-Type': 'application/json' }
				})
			)
		);
		const response = await callHandler({
			handler: analyzeReceipt,
			db: testDb.db,
			params: { id: String(body.data.id) },
			method: 'POST'
		});
		expect(response.status).toBe(200);
		const analyzed = await readJson(response);
		expect(analyzed.data.items).toHaveLength(2);
		expect(analyzed.data.items.map((item: any) => item.extracted.merchant)).toEqual([
			'Uber Trip 1',
			'Uber Trip 2'
		]);

		const badPdf = await uploadViaApi('bad.pdf', Buffer.from('%PDF-1.4 broken'), 'application/pdf');
		const badResponse = await callHandler({
			handler: analyzeReceipt,
			db: testDb.db,
			params: { id: String(badPdf.body.data.id) },
			method: 'POST'
		});
		expect(badResponse.status).toBe(400);
		expect((await readJson(badResponse)).error.code).toBe('INVALID_RECEIPT');
	});

	it('returns analysis errors for invalid IDs, missing receipts, disabled AI, and provider failures', async () => {
		const invalid = await callHandler({
			handler: analyzeReceipt,
			db: testDb.db,
			params: { id: 'abc' },
			method: 'POST'
		});
		expect(invalid.status).toBe(400);
		const missing = await callHandler({
			handler: analyzeReceipt,
			db: testDb.db,
			params: { id: '99999' },
			method: 'POST'
		});
		expect(missing.status).toBe(404);

		const { body } = await uploadViaApi();
		const disabled = await callHandler({
			handler: analyzeReceipt,
			db: testDb.db,
			params: { id: String(body.data.id) },
			method: 'POST'
		});
		expect(disabled.status).toBe(400);
		expect((await readJson(disabled)).error.code).toBe('AI_NOT_CONFIGURED');

		await new AiSettingsRepository(testDb.db).update({
			enabled: true,
			base_url: 'https://ollama.com/v1',
			model: 'm'
		});
		const { body: second } = await uploadViaApi('second.png');
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(
				new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429 })
			)
		);
		const provider = await callHandler({
			handler: analyzeReceipt,
			db: testDb.db,
			params: { id: String(second.data.id) },
			method: 'POST'
		});
		expect(provider.status).toBe(502);
		expect((await readJson(provider)).error.code).toBe('AI_PROVIDER_ERROR');

		const { body: third } = await uploadViaApi('third.png');
		vi.stubGlobal(
			'fetch',
			vi.fn().mockImplementation(async () =>
				new Response(
					JSON.stringify({
						choices: [{ message: { role: 'assistant', content: 'no tool' } }]
					}),
					{ status: 200 }
				)
			)
		);
		const invalidOutput = await callHandler({
			handler: analyzeReceipt,
			db: testDb.db,
			params: { id: String(third.data.id) },
			method: 'POST'
		});
		expect(invalidOutput.status).toBe(502);
		expect((await readJson(invalidOutput)).error.code).toBe('AI_INVALID_RESPONSE');

		const { body: fourth } = await uploadViaApi('fourth.png');
		vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network')));
		const network = await callHandler({
			handler: analyzeReceipt,
			db: testDb.db,
			params: { id: String(fourth.data.id) },
			method: 'POST'
		});
		expect(network.status).toBe(502);
	});

	it('confirms receipts and creates transactions from receipts', async () => {
		const account = await seedAccount(testDb.db, { code: '4242' });
		const tx = await seedTransaction(testDb.db, account.id!);
		const { body } = await uploadViaApi('confirm.png');
		const id = body.data.id;
		const [item] = await seedAnalyzedItem(id);

		const invalidBody = await callHandler({
			handler: confirmReceipt,
			db: testDb.db,
			params: { id: String(id) },
			method: 'POST',
			body: { transaction_id: 0 }
		});
		expect(invalidBody.status).toBe(400);
		const invalidId = await callHandler({
			handler: confirmReceipt,
			db: testDb.db,
			params: { id: 'abc' },
			method: 'POST',
			body: { transaction_id: tx.id }
		});
		expect(invalidId.status).toBe(400);
		const missingTx = await callHandler({
			handler: confirmReceipt,
			db: testDb.db,
			params: { id: String(id) },
			method: 'POST',
			body: { transaction_id: 99999 }
		});
		expect(missingTx.status).toBe(404);

		const confirmed = await callHandler({
			handler: confirmReceipt,
			db: testDb.db,
			params: { id: String(id) },
			method: 'POST',
			body: { transaction_id: tx.id }
		});
		expect(confirmed.status).toBe(200);
		expect((await readJson(confirmed)).data).toMatchObject({
			status: 'confirmed',
			items: [{ id: item.id, status: 'confirmed', matchedTransactionId: tx.id }]
		});

		// Multi-item receipt requires item_id.
		const { body: multiBody } = await uploadViaApi('multi-confirm.png');
		const multiItems = await seedAnalyzedItem(multiBody.data.id, 2);
		const itemRequired = await callHandler({
			handler: confirmReceipt,
			db: testDb.db,
			params: { id: String(multiBody.data.id) },
			method: 'POST',
			body: { transaction_id: tx.id }
		});
		expect(itemRequired.status).toBe(400);
		expect((await readJson(itemRequired)).error.code).toBe('ITEM_REQUIRED');
		const partialConfirm = await callHandler({
			handler: confirmReceipt,
			db: testDb.db,
			params: { id: String(multiBody.data.id) },
			method: 'POST',
			body: { transaction_id: tx.id, item_id: multiItems[0].id }
		});
		expect(partialConfirm.status).toBe(200);
		expect((await readJson(partialConfirm)).data.status).toBe('analyzed');

		const { body: createBody } = await uploadViaApi('create.png');
		const createId = createBody.data.id;
		await seedAnalyzedItem(createId);
		const createInvalidId = await callHandler({
			handler: createFromReceipt,
			db: testDb.db,
			params: { id: 'abc' },
			method: 'POST',
			body: {}
		});
		expect(createInvalidId.status).toBe(400);
		const badValidation = await callHandler({
			handler: createFromReceipt,
			db: testDb.db,
			params: { id: String(createId) },
			method: 'POST',
			body: { transaction_date: '2025-01-15', account_id: account.id, total_cents: 1000, lines: [{ amount_cents: 500 }] }
		});
		expect(badValidation.status).toBe(400);
		const missingReceipt = await callHandler({
			handler: createFromReceipt,
			db: testDb.db,
			params: { id: '99999' },
			method: 'POST',
			body: {
				transaction_date: '2025-01-15',
				account_id: account.id,
				total_cents: 100,
				lines: [{ amount_cents: 100 }]
			}
		});
		expect(missingReceipt.status).toBe(404);

		const created = await callHandler({
			handler: createFromReceipt,
			db: testDb.db,
			params: { id: String(createId) },
			method: 'POST',
			body: {
				transaction_date: '2025-01-15',
				account_id: account.id,
				counterparty: 'Corner Store',
				total_cents: 1234,
				status: 'posted',
				lines: [{ description: 'Snacks', amount_cents: 1234 }]
			}
		});
		expect(created.status).toBe(201);
		const createdBody = await readJson(created);
		expect(createdBody.data.transaction).toMatchObject({ total_cents: 1234 });
		expect(createdBody.data.receipt.status).toBe('confirmed');

		// Partial failure path after transaction creation.
		const { body: partialBody } = await uploadViaApi('partial.png');
		const partialId = partialBody.data.id;
		await seedAnalyzedItem(partialId);
		vi.spyOn(ReceiptService.prototype, 'confirmReceipt').mockRejectedValueOnce(
			new Error('attach failed')
		);
		const partial = await callHandler({
			handler: createFromReceipt,
			db: testDb.db,
			params: { id: String(partialId) },
			method: 'POST',
			body: {
				transaction_date: '2025-01-16',
				account_id: account.id,
				total_cents: 500,
				status: 'posted',
				lines: [{ amount_cents: 500 }]
			}
		});
		expect(partial.status).toBe(500);
		const partialError = await readJson(partial);
		expect(partialError.error.code).toBe('RECEIPT_ATTACH_FAILED');
		expect(partialError.error.details.transaction_id).toBeGreaterThan(0);
		vi.restoreAllMocks();
	});

	it('handles DB failures and unexpected errors across receipt endpoints', async () => {
		const listFailure = await callHandler({ handler: listReceipts, db: null });
		expect(listFailure.status).toBe(500);
		const getFailure = await callHandler({
			handler: getReceipt,
			db: null,
			params: { id: '1' }
		});
		expect(getFailure.status).toBe(500);
		const deleteFailure = await callHandler({
			handler: deleteReceipt,
			db: null,
			params: { id: '1' },
			method: 'DELETE'
		});
		expect(deleteFailure.status).toBe(500);
		const fileFailure = await callHandler({
			handler: getReceiptFile,
			db: null,
			params: { id: '1' }
		});
		expect(fileFailure.status).toBe(500);
		const confirmFailure = await callHandler({
			handler: confirmReceipt,
			db: null,
			params: { id: '1' },
			method: 'POST',
			body: { transaction_id: 1 }
		});
		expect(confirmFailure.status).toBe(500);
		const createFailure = await callHandler({
			handler: createFromReceipt,
			db: null,
			params: { id: '1' },
			method: 'POST',
			body: {
				transaction_date: '2025-01-15',
				account_id: 1,
				total_cents: 100,
				lines: [{ amount_cents: 100 }]
			}
		});
		expect(createFailure.status).toBe(500);
		// Upload DB failure after valid file creation
		const form = new FormData();
		form.append('file', new File([PNG], 'x.png', { type: 'image/png' }));
		const uploadFailure = await callHandler({
			handler: uploadReceipt,
			db: null,
			method: 'POST',
			request: new Request('http://localhost/api/receipts', { method: 'POST', body: form })
		});
		expect(uploadFailure.status).toBe(500);

		// Analyze unexpected error path (service mocked to throw non-ReceiptError)
		vi.spyOn(ReceiptService.prototype, 'analyzeReceipt').mockRejectedValueOnce(
			new Error('unexpected')
		);
		const analyzeUnexpected = await callHandler({
			handler: analyzeReceipt,
			db: testDb.db,
			params: { id: '1' },
			method: 'POST'
		});
		expect(analyzeUnexpected.status).toBe(500);
		vi.restoreAllMocks();

		// File exists check for uploaded receipt
		const { body: uploaded } = await uploadViaApi();
		const repo = new ReceiptRepository(testDb.db);
		expect(await repo.findById(uploaded.data.id)).not.toBeNull();
		expect(existsSync(join(uploadDir, 'receipts'))).toBe(true);
	});
});
