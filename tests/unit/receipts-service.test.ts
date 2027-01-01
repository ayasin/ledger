import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ReceiptError,
	ReceiptPartialCreateError,
	ReceiptService,
	toReceiptView
} from '../../src/lib/server/services/receipts';
import { AttachmentRepository } from '../../src/lib/server/repositories/attachments';
import { ReceiptRepository } from '../../src/lib/server/repositories/receipts';
import { TransactionRepository } from '../../src/lib/server/repositories/transactions';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { createTestPdf } from '../helpers/pdf';
import { seedAccount, seedTransaction } from '../helpers/seed';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const WEBP = Buffer.from('RIFF\x00\x00\x00\x00WEBP1234', 'binary');
const PDF = createTestPdf(['Receipt One', 'Receipt Two']);

const extracted = {
	merchant: 'Corner Store',
	date: '2025-01-15',
	total_cents: 1234,
	currency: 'USD',
	line_items: [{ description: 'Snacks', amount_cents: 1234 }],
	tip_cents: null,
	tax_cents: null,
	payment_last4: null,
	reference: null,
	confidence: 0.9
};

const extracted2 = {
	...extracted,
	merchant: 'Second Store',
	total_cents: 500,
	line_items: [{ description: 'Drink', amount_cents: 500 }]
};

describe('ReceiptService', () => {
	let testDb: TestDatabase;
	let uploadDir: string;
	let originalUploadDir: string | undefined;
	let extractionService: { extractFromFile: ReturnType<typeof vi.fn> };
	let matchingService: { findMatches: ReturnType<typeof vi.fn> };
	let service: ReceiptService;

	beforeEach(() => {
		originalUploadDir = process.env.UPLOAD_DIR;
		uploadDir = mkdtempSync(join(tmpdir(), 'ledger-receipts-'));
		process.env.UPLOAD_DIR = uploadDir;
		testDb = createTestDb();
		extractionService = { extractFromFile: vi.fn() };
		matchingService = { findMatches: vi.fn() };
		service = new ReceiptService(testDb.db, {
			extractionService: extractionService as any,
			matchingService: matchingService as any
		});
	});

	afterEach(() => {
		testDb.close();
		if (originalUploadDir === undefined) delete process.env.UPLOAD_DIR;
		else process.env.UPLOAD_DIR = originalUploadDir;
		rmSync(uploadDir, { recursive: true, force: true });
	});

	async function uploadValid(buffer: Buffer = PNG, mime = 'image/png', filename = 'receipt.png') {
		return service.createReceipt({ filename, mimeType: mime, buffer });
	}

	async function uploadAnalyzed(
		receipts = [extracted],
		matches: any[][] = receipts.map(() => [{ score: 80, transaction: { id: 1 } }])
	) {
		const receipt = await uploadValid();
		extractionService.extractFromFile.mockResolvedValue({ receipts, model: 'vision' });
		matchingService.findMatches.mockReset();
		for (const result of matches) {
			matchingService.findMatches.mockResolvedValueOnce(result);
		}
		return service.analyzeReceipt(receipt.id);
	}

	it('validates upload type, size, and magic bytes and stores valid images and PDFs', async () => {
		await expect(
			service.createReceipt({ filename: 'x.txt', mimeType: 'text/plain', buffer: PNG })
		).rejects.toThrow('JPEG, PNG, WebP, and PDF');
		await expect(uploadValid(Buffer.alloc(0))).rejects.toThrow('empty');
		await expect(uploadValid(Buffer.alloc(10 * 1024 * 1024 + 1))).rejects.toThrow('10 MB');
		await expect(uploadValid(JPEG, 'image/png')).rejects.toThrow('do not match');
		await expect(uploadValid(PNG, 'application/pdf')).rejects.toThrow('do not match');

		const png = await uploadValid(PNG, 'image/png', 'a.png');
		const jpeg = await uploadValid(JPEG, 'image/jpeg', 'b.jpg');
		const webp = await uploadValid(WEBP, 'image/webp', 'c.webp');
		const pdf = await uploadValid(PDF, 'application/pdf', 'bundle.pdf');
		expect(png).toMatchObject({ filename: 'a.png', mimeType: 'image/png', status: 'uploaded', items: [] });
		expect(jpeg.status).toBe('uploaded');
		expect(webp.status).toBe('uploaded');
		expect(pdf).toMatchObject({ filename: 'bundle.pdf', mimeType: 'application/pdf' });
		const file = await service.getReceiptFile(png.id);
		expect(file.buffer.equals(PNG)).toBe(true);
		const pdfFile = await service.getReceiptFile(pdf.id);
		expect(pdfFile.buffer.equals(PDF)).toBe(true);
		expect((await service.listReceipts()).length).toBe(4);
		expect((await service.listReceipts('uploaded')).length).toBe(4);
		expect(await service.getReceipt(png.id)).toMatchObject({ id: png.id, items: [] });
		await expect(service.getReceipt(99999)).rejects.toMatchObject({ status: 404 });

		const unnamed = await uploadValid(PNG, 'image/png', '');
		expect(unnamed.filename).toMatch(/\.png$/);
	});

	it('analyzes single-image receipts with extraction + deterministic matching', async () => {
		const receipt = await uploadValid();
		extractionService.extractFromFile.mockResolvedValue({ receipts: [extracted], model: 'vision' });
		matchingService.findMatches.mockResolvedValue([{ score: 80, transaction: { id: 1 } }]);
		const analyzed = await service.analyzeReceipt(receipt.id);
		expect(analyzed).toMatchObject({
			status: 'analyzed',
			error: null,
			items: [
				{
					index: 0,
					status: 'pending',
					extracted,
					matches: [{ score: 80 }],
					matchedTransactionId: null
				}
			]
		});
		expect(extractionService.extractFromFile).toHaveBeenCalledWith(
			expect.stringContaining('receipts'),
			'image/png'
		);
		expect(matchingService.findMatches).toHaveBeenCalledWith(extracted);
	});

	it('analyzes multi-receipt PDFs into separate receipt items with independent matches', async () => {
		const receipt = await uploadValid(PDF, 'application/pdf', 'uber-batch.pdf');
		extractionService.extractFromFile.mockResolvedValue({
			receipts: [extracted, extracted2],
			model: 'vision'
		});
		matchingService.findMatches
			.mockResolvedValueOnce([{ score: 80, transaction: { id: 1 } }])
			.mockResolvedValueOnce([{ score: 70, transaction: { id: 2 } }]);
		const analyzed = await service.analyzeReceipt(receipt.id);
		expect(analyzed.items).toHaveLength(2);
		expect(analyzed.items[0]).toMatchObject({
			index: 0,
			extracted: { merchant: 'Corner Store' },
			matches: [{ score: 80, transaction: { id: 1 } }]
		});
		expect(analyzed.items[1]).toMatchObject({
			index: 1,
			extracted: { merchant: 'Second Store' },
			matches: [{ score: 70, transaction: { id: 2 } }]
		});
		expect(extractionService.extractFromFile).toHaveBeenCalledWith(
			expect.stringContaining('.pdf'),
			'application/pdf'
		);
		expect(matchingService.findMatches).toHaveBeenCalledTimes(2);
	});

	it('marks analysis failed when file is missing or extraction fails, and guards states', async () => {
		const missingFile = await uploadValid();
		const repo = new ReceiptRepository(testDb.db);
		const stored = await repo.findById(missingFile.id);
		unlinkSync(stored!.file_path);
		const failedView = await service.analyzeReceipt(missingFile.id);
		expect(failedView.status).toBe('failed');
		expect(failedView.error).toContain('file not found');

		const receipt = await uploadValid();
		extractionService.extractFromFile.mockRejectedValue(new Error('vision down'));
		await expect(service.analyzeReceipt(receipt.id)).rejects.toThrow('vision down');
		expect((await service.getReceipt(receipt.id)).status).toBe('failed');
		expect((await service.getReceipt(receipt.id)).error).toBe('vision down');
		const stringFailure = await uploadValid();
		extractionService.extractFromFile.mockRejectedValue('plain failure');
		await expect(service.analyzeReceipt(stringFailure.id)).rejects.toBe('plain failure');
		expect((await service.getReceipt(stringFailure.id)).error).toBe('plain failure');

		await expect(service.analyzeReceipt(99999)).rejects.toMatchObject({ status: 404 });

		const account = await seedAccount(testDb.db);
		const tx = await seedTransaction(testDb.db, account.id!);
		const analyzed = await uploadAnalyzed();
		await service.confirmReceipt(analyzed.id, tx.id!);
		await expect(service.analyzeReceipt(analyzed.id)).rejects.toMatchObject({
			status: 409,
			code: 'ALREADY_CONFIRMED'
		});
	});

	it('prevents concurrent analysis of the same receipt', async () => {
		const receipt = await uploadValid();
		let resolveExtraction!: (value: any) => void;
		let started!: () => void;
		const startedPromise = new Promise<void>((resolve) => (started = resolve));
		extractionService.extractFromFile.mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveExtraction = resolve;
					started();
				})
		);
		matchingService.findMatches.mockResolvedValue([]);
		const first = service.analyzeReceipt(receipt.id);
		await startedPromise;
		await expect(service.analyzeReceipt(receipt.id)).rejects.toMatchObject({
			status: 409,
			code: 'ANALYZING'
		});
		resolveExtraction({ receipts: [extracted], model: 'vision' });
		await expect(first).resolves.toMatchObject({ status: 'analyzed' });
	});

	it('confirms receipts by attaching to an existing transaction with single/multi item rules', async () => {
		const account = await seedAccount(testDb.db, { code: '4242' });
		const tx = await seedTransaction(testDb.db, account.id!);
		const analyzed = await uploadAnalyzed();
		const confirmed = await service.confirmReceipt(analyzed.id, tx.id!);
		expect(confirmed).toMatchObject({
			status: 'confirmed',
			items: [{ status: 'confirmed', matchedTransactionId: tx.id }]
		});
		const attachments = await new AttachmentRepository(testDb.db).findByTransactionId(tx.id!);
		expect(attachments).toHaveLength(1);
		expect(attachments[0]).toMatchObject({
			filename: 'receipt.png',
			mime_type: 'image/png',
			description: 'Receipt'
		});

		await expect(service.confirmReceipt(analyzed.id, tx.id!)).rejects.toMatchObject({
			status: 409,
			code: 'ALREADY_CONFIRMED'
		});
		await expect(service.confirmReceipt(99999, tx.id!)).rejects.toMatchObject({ status: 404 });

		const unanalyzed = await uploadValid();
		await expect(service.confirmReceipt(unanalyzed.id, tx.id!)).rejects.toMatchObject({
			status: 400,
			code: 'NOT_ANALYZED'
		});

		const another = await uploadAnalyzed();
		await expect(service.confirmReceipt(another.id, 99999)).rejects.toMatchObject({
			status: 404,
			code: 'TRANSACTION_NOT_FOUND'
		});
		await expect(service.confirmReceipt(another.id, tx.id!, 99999)).rejects.toMatchObject({
			status: 404,
			code: 'ITEM_NOT_FOUND'
		});

		// Multi-receipt PDF: item_id required, confirm each item independently.
		const multi = await uploadAnalyzed([extracted, extracted2]);
		await expect(service.confirmReceipt(multi.id, tx.id!)).rejects.toMatchObject({
			status: 400,
			code: 'ITEM_REQUIRED'
		});
		const tx2 = await seedTransaction(testDb.db, account.id!);
		const partial = await service.confirmReceipt(multi.id, tx.id!, multi.items[0].id);
		expect(partial.status).toBe('analyzed');
		expect(partial.items[0]).toMatchObject({
			status: 'confirmed',
			matchedTransactionId: tx.id
		});
		expect(partial.items[1].status).toBe('pending');
		const complete = await service.confirmReceipt(multi.id, tx2.id!, multi.items[1].id);
		expect(complete.status).toBe('confirmed');
		expect(complete.items[1]).toMatchObject({
			status: 'confirmed',
			matchedTransactionId: tx2.id
		});
		await expect(service.confirmReceipt(multi.id, tx2.id!, multi.items[0].id)).rejects.toMatchObject({
			status: 409,
			code: 'ALREADY_CONFIRMED'
		});
	});

	it('creates a transaction from receipt data then attaches the receipt sequentially', async () => {
		const analyzed = await uploadAnalyzed();
		const account = await seedAccount(testDb.db, { code: '4242' });
		const result = await service.createTransactionFromReceipt(
			analyzed.id,
			{
				transaction_date: new Date('2025-01-15T00:00:00Z'),
				account_id: account.id!,
				counterparty: 'Corner Store',
				total_cents: 1234,
				status: 'posted'
			},
			[{ description: 'Snacks', amount_cents: 1234 }]
		);
		expect(result.transaction).toMatchObject({ total_cents: 1234, counterparty: 'Corner Store' });
		expect(result.receipt).toMatchObject({
			status: 'confirmed',
			items: [{ status: 'confirmed', matchedTransactionId: result.transaction.id }]
		});
		expect(
			await new TransactionRepository(testDb.db).findById(result.transaction.id!)
		).not.toBeNull();

		await expect(
			service.createTransactionFromReceipt(
				analyzed.id,
				{
					transaction_date: new Date(),
					account_id: account.id!,
					total_cents: 100
				},
				[{ amount_cents: 100 }]
			)
		).rejects.toMatchObject({ status: 409 });

		await expect(
			service.createTransactionFromReceipt(
				99999,
				{ transaction_date: new Date(), account_id: account.id!, total_cents: 100 },
				[{ amount_cents: 100 }]
			)
		).rejects.toMatchObject({ status: 404 });

		// Multi-receipt creation targets only the selected item.
		const multi = await uploadAnalyzed([extracted, extracted2]);
		const multiResult = await service.createTransactionFromReceipt(
			multi.id,
			{
				transaction_date: new Date('2025-01-15T00:00:00Z'),
				account_id: account.id!,
				total_cents: 500,
				status: 'posted'
			},
			[{ amount_cents: 500 }],
			multi.items[1].id
		);
		expect(multiResult.receipt.items[0].status).toBe('pending');
		expect(multiResult.receipt.items[1]).toMatchObject({
			status: 'confirmed',
			matchedTransactionId: multiResult.transaction.id
		});

		// Simulate attachment failure after transaction creation.
		const failingReceipt = await uploadAnalyzed();
		vi.spyOn(service, 'confirmReceipt').mockRejectedValueOnce(new Error('attach failed'));
		const failure = await service
			.createTransactionFromReceipt(
				failingReceipt.id,
				{
					transaction_date: new Date('2025-01-16T00:00:00Z'),
					account_id: account.id!,
					total_cents: 500,
					status: 'posted'
				},
				[{ amount_cents: 500 }]
			)
			.catch((error) => error);
		expect(failure).toBeInstanceOf(ReceiptPartialCreateError);
		expect(failure.message).toContain('attach failed');
		expect(
			await new TransactionRepository(testDb.db).findById(failure.transactionId)
		).not.toBeNull();

		const stringAttachFailure = await uploadAnalyzed();
		vi.spyOn(service, 'confirmReceipt').mockRejectedValueOnce('plain attach failure');
		const partialWithString = await service
			.createTransactionFromReceipt(
				stringAttachFailure.id,
				{
					transaction_date: new Date('2025-01-16T00:00:00Z'),
					account_id: account.id!,
					total_cents: 250,
					status: 'posted'
				},
				[{ amount_cents: 250 }]
			)
			.catch((error) => error);
		expect(partialWithString).toBeInstanceOf(ReceiptPartialCreateError);
		expect(partialWithString.message).toContain('plain attach failure');
	});

	it('deletes unconfirmed/confirmed receipts respecting shared-file rules and serves files', async () => {
		const receipt = await uploadValid();
		const stored = await new ReceiptRepository(testDb.db).findById(receipt.id);
		expect(existsSync(stored!.file_path)).toBe(true);
		await service.deleteReceipt(receipt.id);
		expect(existsSync(stored!.file_path)).toBe(false);
		await expect(service.deleteReceipt(receipt.id)).rejects.toMatchObject({ status: 404 });

		const analyzedReceipt = await uploadAnalyzed();
		const analyzedStored = await new ReceiptRepository(testDb.db).findById(analyzedReceipt.id);
		const account = await seedAccount(testDb.db);
		const tx = await seedTransaction(testDb.db, account.id!);
		await service.confirmReceipt(analyzedReceipt.id, tx.id!);
		await expect(service.deleteReceipt(analyzedReceipt.id)).rejects.toMatchObject({
			status: 409,
			code: 'LINKED_ATTACHMENT'
		});
		const attachments = await new AttachmentRepository(testDb.db).findByTransactionId(tx.id!);
		await new AttachmentRepository(testDb.db).delete(attachments[0].id);
		await service.deleteReceipt(analyzedReceipt.id);
		expect(existsSync(analyzedStored!.file_path)).toBe(false);

		const fileReceipt = await uploadValid();
		const fileStored = await new ReceiptRepository(testDb.db).findById(fileReceipt.id);
		unlinkSync(fileStored!.file_path);
		await expect(service.getReceiptFile(fileReceipt.id)).rejects.toMatchObject({
			status: 404,
			code: 'FILE_NOT_FOUND'
		});
		await expect(service.getReceiptFile(99999)).rejects.toMatchObject({ status: 404 });
		await service.deleteReceipt(fileReceipt.id);
	});

	it('parses stored item JSON defensively in toReceiptView', async () => {
		const receipt = await uploadValid();
		const repo = new ReceiptRepository(testDb.db);
		const row = (await repo.findById(receipt.id))!;
		const items = await repo.createItems(receipt.id, [
			{ extracted_json: '{bad json', matches_json: 'not json' }
		]);
		const view = toReceiptView(row, items);
		expect(view.items[0].extracted).toBeNull();
		expect(view.items[0].matches).toBeNull();
		expect(toReceiptView(row)).toMatchObject({ items: [] });
		expect(new ReceiptError('bad', 400, 'X')).toMatchObject({
			message: 'bad',
			status: 400,
			code: 'X'
		});
	});
});
