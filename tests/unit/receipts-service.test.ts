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
import { seedAccount, seedTransaction } from '../helpers/seed';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const WEBP = Buffer.from('RIFF\x00\x00\x00\x00WEBP1234', 'binary');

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

describe('ReceiptService', () => {
	let testDb: TestDatabase;
	let uploadDir: string;
	let originalUploadDir: string | undefined;
	let extractionService: { extractFromImage: ReturnType<typeof vi.fn> };
	let matchingService: { findMatches: ReturnType<typeof vi.fn> };
	let service: ReceiptService;

	beforeEach(() => {
		originalUploadDir = process.env.UPLOAD_DIR;
		uploadDir = mkdtempSync(join(tmpdir(), 'ledger-receipts-'));
		process.env.UPLOAD_DIR = uploadDir;
		testDb = createTestDb();
		extractionService = { extractFromImage: vi.fn() };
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

	async function uploadValid(buffer = PNG, mime = 'image/png', filename = 'receipt.png') {
		return service.createReceipt({ filename, mimeType: mime, buffer });
	}

	it('validates upload type, size, and magic bytes and stores valid images', async () => {
		await expect(
			service.createReceipt({ filename: 'x.pdf', mimeType: 'application/pdf', buffer: PNG })
		).rejects.toThrow('Only JPEG, PNG, and WebP');
		await expect(uploadValid(Buffer.alloc(0))).rejects.toThrow('empty');
		await expect(uploadValid(Buffer.alloc(10 * 1024 * 1024 + 1))).rejects.toThrow('10 MB');
		await expect(uploadValid(JPEG, 'image/png')).rejects.toThrow('do not match');

		const png = await uploadValid(PNG, 'image/png', 'a.png');
		const jpeg = await uploadValid(JPEG, 'image/jpeg', 'b.jpg');
		const webp = await uploadValid(WEBP, 'image/webp', 'c.webp');
		expect(png).toMatchObject({ filename: 'a.png', mimeType: 'image/png', status: 'uploaded' });
		expect(jpeg.status).toBe('uploaded');
		expect(webp.status).toBe('uploaded');
		const file = await service.getReceiptFile(png.id);
		expect(file.buffer.equals(PNG)).toBe(true);
		expect((await service.listReceipts()).length).toBe(3);
		expect((await service.listReceipts('uploaded')).length).toBe(3);
		expect(await service.getReceipt(png.id)).toMatchObject({ id: png.id });
		await expect(service.getReceipt(99999)).rejects.toMatchObject({ status: 404 });

		const unnamed = await uploadValid(PNG, 'image/png', '');
		expect(unnamed.filename).toMatch(/\.png$/);
	});

	it('analyzes receipts with extraction + deterministic matching', async () => {
		const receipt = await uploadValid();
		extractionService.extractFromImage.mockResolvedValue({ extracted, model: 'vision' });
		matchingService.findMatches.mockResolvedValue([{ score: 80, transaction: { id: 1 } }]);
		const analyzed = await service.analyzeReceipt(receipt.id);
		expect(analyzed).toMatchObject({
			status: 'analyzed',
			extracted,
			matches: [{ score: 80 }],
			error: null
		});
		expect(extractionService.extractFromImage).toHaveBeenCalledWith(
			expect.stringContaining('receipts'),
			'image/png'
		);
		expect(matchingService.findMatches).toHaveBeenCalledWith(extracted);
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
		extractionService.extractFromImage.mockRejectedValue(new Error('vision down'));
		await expect(service.analyzeReceipt(receipt.id)).rejects.toThrow('vision down');
		expect((await service.getReceipt(receipt.id)).status).toBe('failed');
		expect((await service.getReceipt(receipt.id)).error).toBe('vision down');
		const stringFailure = await uploadValid();
		extractionService.extractFromImage.mockRejectedValue('plain failure');
		await expect(service.analyzeReceipt(stringFailure.id)).rejects.toBe('plain failure');
		expect((await service.getReceipt(stringFailure.id)).error).toBe('plain failure');

		await expect(service.analyzeReceipt(99999)).rejects.toMatchObject({ status: 404 });

		const account = await seedAccount(testDb.db);
		const tx = await seedTransaction(testDb.db, account.id!);
		const toConfirm = await uploadValid();
		await service.confirmReceipt(toConfirm.id, tx.id!);
		await expect(service.analyzeReceipt(toConfirm.id)).rejects.toMatchObject({
			status: 409,
			code: 'ALREADY_CONFIRMED'
		});
	});

	it('prevents concurrent analysis of the same receipt', async () => {
		const receipt = await uploadValid();
		let resolveExtraction!: (value: any) => void;
		let started!: () => void;
		const startedPromise = new Promise<void>((resolve) => (started = resolve));
		extractionService.extractFromImage.mockImplementation(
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
		resolveExtraction({ extracted, model: 'vision' });
		await expect(first).resolves.toMatchObject({ status: 'analyzed' });
	});

	it('confirms receipts by attaching to an existing transaction', async () => {
		const receipt = await uploadValid();
		const account = await seedAccount(testDb.db, { code: '4242' });
		const tx = await seedTransaction(testDb.db, account.id!);
		const confirmed = await service.confirmReceipt(receipt.id, tx.id!);
		expect(confirmed).toMatchObject({
			status: 'confirmed',
			matchedTransactionId: tx.id
		});
		const attachments = await new AttachmentRepository(testDb.db).findByTransactionId(tx.id!);
		expect(attachments).toHaveLength(1);
		expect(attachments[0]).toMatchObject({
			filename: 'receipt.png',
			mime_type: 'image/png',
			description: 'Receipt'
		});

		await expect(service.confirmReceipt(receipt.id, tx.id!)).rejects.toMatchObject({
			status: 409,
			code: 'ALREADY_CONFIRMED'
		});
		await expect(service.confirmReceipt(99999, tx.id!)).rejects.toMatchObject({ status: 404 });
		const another = await uploadValid();
		await expect(service.confirmReceipt(another.id, 99999)).rejects.toMatchObject({
			status: 404,
			code: 'TRANSACTION_NOT_FOUND'
		});
	});

	it('creates a transaction from receipt data then attaches the receipt sequentially', async () => {
		const receipt = await uploadValid();
		const account = await seedAccount(testDb.db, { code: '4242' });
		const result = await service.createTransactionFromReceipt(
			receipt.id,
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
			matchedTransactionId: result.transaction.id
		});
		expect(
			await new TransactionRepository(testDb.db).findById(result.transaction.id!)
		).not.toBeNull();

		await expect(
			service.createTransactionFromReceipt(
				receipt.id,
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

		// Simulate attachment failure after transaction creation.
		const failingReceipt = await uploadValid();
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
	});

	it('deletes unconfirmed/confirmed receipts respecting shared-file rules and serves files', async () => {
		const receipt = await uploadValid();
		const stored = await new ReceiptRepository(testDb.db).findById(receipt.id);
		expect(existsSync(stored!.file_path)).toBe(true);
		await service.deleteReceipt(receipt.id);
		expect(existsSync(stored!.file_path)).toBe(false);
		await expect(service.deleteReceipt(receipt.id)).rejects.toMatchObject({ status: 404 });

		const confirmedReceipt = await uploadValid();
		const confirmedStored = await new ReceiptRepository(testDb.db).findById(confirmedReceipt.id);
		const account = await seedAccount(testDb.db);
		const tx = await seedTransaction(testDb.db, account.id!);
		await service.confirmReceipt(confirmedReceipt.id, tx.id!);
		await expect(service.deleteReceipt(confirmedReceipt.id)).rejects.toMatchObject({
			status: 409,
			code: 'LINKED_ATTACHMENT'
		});
		const attachments = await new AttachmentRepository(testDb.db).findByTransactionId(tx.id!);
		await new AttachmentRepository(testDb.db).delete(attachments[0].id);
		await service.deleteReceipt(confirmedReceipt.id);
		expect(existsSync(confirmedStored!.file_path)).toBe(false);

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

	it('parses stored JSON defensively in toReceiptView', async () => {
		const receipt = await uploadValid();
		const repo = new ReceiptRepository(testDb.db);
		const updated = await repo.update(receipt.id, {
			extracted_json: '{bad json',
			matches_json: 'not json'
		});
		const view = toReceiptView(updated!);
		expect(view.extracted).toBeNull();
		expect(view.matches).toBeNull();
		expect(
			toReceiptView({
				...(await repo.findById(receipt.id))!,
				extracted_json: null,
				matches_json: null
			})
		).toMatchObject({ extracted: null, matches: null });
	});
});
