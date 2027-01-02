import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	MAX_STATEMENT_PDF_PAGES,
	MAX_STATEMENT_TRANSACTIONS,
	STATEMENT_EXTRACTION_TOOL,
	StatementExtractionError,
	StatementExtractionService,
	extractedStatementSchema,
	extractedStatementTransactionSchema,
	normalizeStatementTransaction
} from '../../src/lib/server/services/statement-extraction';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { createTestPdf } from '../helpers/pdf';

const extractedTransaction = {
	transaction_date: '2025-01-15',
	counterparty: 'Uber',
	amount_cents: -1234,
	receipt_currency: null,
	receipt_total_cents: null,
	reference: null,
	memo: null,
	description: 'Ride',
	category_name: null,
	confidence: 0.92
};

describe('StatementExtractionService', () => {
	let testDb: TestDatabase;

	beforeEach(() => {
		testDb = createTestDb();
	});

	afterEach(() => {
		testDb.close();
	});

	it('renders PDF pages and asks the vision model for structured statement transactions', async () => {
		const aiService = {
			requestStructured: vi.fn().mockResolvedValue({
				data: { transactions: [extractedTransaction] },
				model: 'vision-model'
			})
		};
		const service = new StatementExtractionService(testDb.db, aiService as any);
		const result = await service.extractFromPdf(createTestPdf(['Statement 1', 'Statement 2']), {
			accountName: 'Checking',
			accountCurrency: 'usd'
		});
		expect(result.model).toBe('vision-model');
		expect(result.transactions).toHaveLength(1);
		expect(result.transactions[0]).toMatchObject({
			counterparty: 'Uber',
			amount_cents: -1234,
			receipt_currency: null,
			receipt_total_cents: null,
			exchange_rate_thousandths: null
		});

		const options = aiService.requestStructured.mock.calls[0][0];
		expect(options.tool).toEqual(STATEMENT_EXTRACTION_TOOL);
		expect(options.capability).toBe('vision');
		expect(options.schema).toBe(extractedStatementSchema);
		expect(options.maxTokens).toBe(250_000);
		expect(options.timeoutMs).toBe(300_000);
		expect(options.maxRetries).toBe(2);
		expect(options.reasoningEffort).toBe('none');
		expect(options.systemPrompt).toContain('MUST respond by calling the submit_statement_extraction tool');
		expect(options.systemPrompt).toContain('BOTH the original/receipt currency amount and the charged/settlement currency amount');
		expect(options.systemPrompt).toContain('only original/receipt currencies currently used are USD and MXN');
		expect(options.userContent).toHaveLength(3);
		expect(options.userContent[0].text).toContain('USD');
		expect(options.userContent[0].text).toContain('Checking');
		expect(options.userContent[0].text).toContain('pages 1-2');
		expect(options.userContent[0].text).toContain('2 total page(s)');
		expect(options.userContent[1].image_url.url).toMatch(/^data:image\/png;base64,/);
		expect(options.systemPrompt).toContain('charges, purchases, withdrawals, debits');
		expect(options.systemPrompt).toContain('opening/closing balances');
	});

	it('splits larger statements into page batches and combines extracted transactions', async () => {
		const aiService = {
			requestStructured: vi
				.fn()
				.mockResolvedValueOnce({
					data: { transactions: [extractedTransaction] },
					model: 'vision-model'
				})
				.mockResolvedValueOnce({
					data: {
						transactions: [{ ...extractedTransaction, counterparty: 'Page Three Merchant' }]
					},
					model: 'vision-model'
				})
				.mockResolvedValueOnce({
					data: {
						transactions: [{ ...extractedTransaction, counterparty: 'Page Five Merchant' }]
					},
					model: 'vision-model'
				})
		};
		const service = new StatementExtractionService(testDb.db, aiService as any);
		const statuses: string[] = [];
		const result = await service.extractFromPdf(
			createTestPdf(['Page 1', 'Page 2', 'Page 3', 'Page 4', 'Page 5']),
			{ accountName: 'Checking', accountCurrency: 'USD' },
			{ onStatus: (message) => statuses.push(message) }
		);
		expect(aiService.requestStructured).toHaveBeenCalledTimes(3);
		expect(aiService.requestStructured.mock.calls[0][0].userContent).toHaveLength(3);
		expect(aiService.requestStructured.mock.calls[1][0].userContent).toHaveLength(3);
		expect(aiService.requestStructured.mock.calls[2][0].userContent).toHaveLength(2);
		expect(aiService.requestStructured.mock.calls[2][0].userContent[0].text).toContain(
			'pages 5-5'
		);
		expect(statuses).toEqual(
			expect.arrayContaining([
				expect.stringContaining('pages 1-2 of 5 (batch 1 of 3)'),
				expect.stringContaining('pages 3-4 of 5 (batch 2 of 3)'),
				expect.stringContaining('pages 5-5 of 5 (batch 3 of 3)')
			])
		);
		expect(result.transactions.map((tx) => tx.counterparty)).toEqual([
			'Uber',
			'Page Three Merchant',
			'Page Five Merchant'
		]);
	});

	it('errors when no pages contain transactions', async () => {
		const aiService = {
			requestStructured: vi.fn().mockResolvedValue({
				data: { transactions: [] },
				model: 'vision-model'
			})
		};
		const service = new StatementExtractionService(testDb.db, aiService as any);
		await expect(
			service.extractFromPdf(createTestPdf(['Summary page']), {
				accountName: 'Checking',
				accountCurrency: 'USD'
			})
		).rejects.toThrow('No transactions were found');
	});

	it('reports status updates and forwards streamed progress events', async () => {
		const aiService = {
			requestStructured: vi.fn().mockImplementation(async (options: any) => {
				options.onProgress?.({ attempt: 0, kind: 'reasoning', delta: 'thinking' });
				return { data: { transactions: [extractedTransaction] }, model: 'vision-model' };
			})
		};
		const service = new StatementExtractionService(testDb.db, aiService as any);
		const statuses: string[] = [];
		const progress = vi.fn();
		await service.extractFromPdf(createTestPdf(['Statement']), {
			accountName: 'Checking',
			accountCurrency: 'USD'
		}, {
			onStatus: (message) => statuses.push(message),
			onProgress: progress
		});
		expect(statuses[0]).toContain('Rendering statement PDF');
		expect(statuses[1]).toContain('Rendered 1 page(s)');
		expect(typeof aiService.requestStructured.mock.calls[0][0].onProgress).toBe('function');
		expect(progress).toHaveBeenCalledWith(
			expect.objectContaining({ attempt: 0, kind: 'reasoning', delta: 'thinking' })
		);
	});

	it('validates PDF buffers, size, and page limits', async () => {
		const aiService = { requestStructured: vi.fn() };
		const service = new StatementExtractionService(testDb.db, aiService as any);
		const context = { accountName: 'Checking', accountCurrency: 'USD' };

		await expect(service.extractFromPdf(Buffer.alloc(0), context)).rejects.toThrow(
			'Statement PDF is empty'
		);
		await expect(
			service.extractFromPdf(Buffer.alloc(10 * 1024 * 1024 + 1), context)
		).rejects.toThrow('10 MB or smaller');
		await expect(service.extractFromPdf(Buffer.from('not a pdf'), context)).rejects.toThrow(
			'valid PDF'
		);
		await expect(
			service.extractFromPdf(Buffer.from('%PDF-1.4 broken'), context)
		).rejects.toBeInstanceOf(StatementExtractionError);
		await expect(
			service.extractFromPdf(
				createTestPdf(
					Array.from({ length: MAX_STATEMENT_PDF_PAGES + 1 }, (_, index) => `Page ${index}`)
				),
				context
			)
		).rejects.toThrow(`${MAX_STATEMENT_PDF_PAGES} pages or fewer`);
		expect(aiService.requestStructured).not.toHaveBeenCalled();
	});

	it('normalizes foreign amounts, same-currency fields, and empty strings', () => {
		const foreign = normalizeStatementTransaction(
			{
				transaction_date: '2025-01-15',
				counterparty: '  OXXO  ',
				amount_cents: -1000,
				receipt_currency: 'mxn',
				receipt_total_cents: 20000,
				reference: '  ',
				memo: 'Snacks',
				description: '',
				category_name: ' Food ',
				confidence: 0.8
			},
			'USD'
		);
		expect(foreign).toEqual({
			transaction_date: '2025-01-15',
			counterparty: 'OXXO',
			amount_cents: -1000,
			receipt_currency: 'MXN',
			receipt_total_cents: 20000,
			exchange_rate_thousandths: 20000,
			reference: null,
			memo: 'Snacks',
			description: null,
			category_name: 'Food',
			confidence: 0.8
		});

		const sameCurrency = normalizeStatementTransaction(
			{
				...extractedTransaction,
				receipt_currency: 'usd',
				receipt_total_cents: 1234
			},
			'USD'
		);
		expect(sameCurrency.receipt_currency).toBeNull();
		expect(sameCurrency.receipt_total_cents).toBeNull();
		expect(sameCurrency.exchange_rate_thousandths).toBeNull();

		const partial = normalizeStatementTransaction({
			...extractedTransaction,
			receipt_currency: 'MXN',
			receipt_total_cents: null
		});
		expect(partial.receipt_currency).toBeNull();

		const zeroAmount = normalizeStatementTransaction({
			...extractedTransaction,
			amount_cents: 0,
			receipt_currency: 'MXN',
			receipt_total_cents: 100
		});
		expect(zeroAmount.receipt_currency).toBeNull();
		expect(zeroAmount.receipt_total_cents).toBeNull();

		const tinyRate = normalizeStatementTransaction({
			...extractedTransaction,
			amount_cents: 100000,
			receipt_currency: 'MXN',
			receipt_total_cents: 1
		});
		expect(tinyRate.receipt_currency).toBeNull();
		expect(tinyRate.exchange_rate_thousandths).toBeNull();
	});

	it('validates extracted transaction and statement schemas', () => {
		const valid = extractedStatementTransactionSchema.parse(extractedTransaction);
		expect(extractedStatementTransactionSchema.safeParse({ ...valid, transaction_date: '01/15/2025' }).success).toBe(false);
		expect(extractedStatementTransactionSchema.safeParse({ ...valid, receipt_currency: 'US' }).success).toBe(false);
		expect(extractedStatementTransactionSchema.safeParse({ ...valid, receipt_total_cents: 0 }).success).toBe(false);
		expect(extractedStatementTransactionSchema.safeParse({ ...valid, confidence: 2 }).success).toBe(false);
		expect(extractedStatementSchema.safeParse({ transactions: [valid] }).success).toBe(true);
		expect(extractedStatementSchema.safeParse({ transactions: [] }).success).toBe(true);
		expect(
			extractedStatementSchema.safeParse({
				transactions: Array.from({ length: MAX_STATEMENT_TRANSACTIONS + 1 }, () => valid)
			}).success
		).toBe(false);
	});
});
