import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	GET as getAttachment, DELETE as deleteAttachment
} from '../../src/routes/api/attachments/[id]/+server';
import { POST as uploadAttachment } from '../../src/routes/api/attachments/+server';
import { AttachmentRepository } from '../../src/lib/server/repositories/attachments';
import { callHandler, readJson } from '../helpers/api';
import { createTestDb, type TestDatabase } from '../helpers/db';
import { seedAccount, seedTransaction } from '../helpers/seed';

describe('attachments API', () => {
	let testDb: TestDatabase;
	let uploadDir: string;
	let originalUploadDir: string | undefined;
	let transactionId: number;

	beforeEach(async () => {
		originalUploadDir = process.env.UPLOAD_DIR;
		uploadDir = mkdtempSync(join(tmpdir(), 'ledger-uploads-'));
		process.env.UPLOAD_DIR = uploadDir;
		testDb = createTestDb();
		const account = await seedAccount(testDb.db);
		transactionId = (await seedTransaction(testDb.db, account.id!)).id!;
	});

	afterEach(() => {
		testDb.close();
		if (originalUploadDir === undefined) {
			delete process.env.UPLOAD_DIR;
		} else {
			process.env.UPLOAD_DIR = originalUploadDir;
		}
		rmSync(uploadDir, { recursive: true, force: true });
	});

	function uploadForm(options: { withFile?: boolean; transactionId?: string | null; description?: string } = {}) {
		const form = new FormData();
		if (options.withFile !== false) {
			form.append(
				'file',
				new File(['receipt contents'], 'receipt.pdf', { type: 'application/pdf' })
			);
		}
		const txId = options.transactionId === undefined ? String(transactionId) : options.transactionId;
		if (txId !== null) form.append('transaction_id', txId);
		if (options.description !== undefined) form.append('description', options.description);
		return form;
	}

	it('uploads a file, stores it on disk, and creates an attachment record', async () => {
		const response = await callHandler({
			handler: uploadAttachment,
			db: testDb.db,
			method: 'POST',
			request: new Request('http://localhost/api/attachments', {
				method: 'POST',
				body: uploadForm({ description: 'Receipt' })
			})
		});
		expect(response.status).toBe(201);
		const body = await readJson(response);
		expect(body.data).toMatchObject({
			transaction_id: transactionId,
			filename: 'receipt.pdf',
			file_size: 16,
			mime_type: 'application/pdf',
			description: 'Receipt'
		});
		expect(body.data.file_path.startsWith(uploadDir)).toBe(true);
		expect(existsSync(body.data.file_path)).toBe(true);
		expect(readFileSync(body.data.file_path, 'utf8')).toBe('receipt contents');
	});

	it('creates the upload directory recursively when it does not exist', async () => {
		process.env.UPLOAD_DIR = join(uploadDir, 'nested', 'uploads');
		const response = await callHandler({
			handler: uploadAttachment,
			db: testDb.db,
			method: 'POST',
			request: new Request('http://localhost/api/attachments', {
				method: 'POST',
				body: uploadForm()
			})
		});
		expect(response.status).toBe(201);
		const body = await readJson(response);
		expect(body.data.file_path.startsWith(join(uploadDir, 'nested', 'uploads'))).toBe(true);
		expect(existsSync(body.data.file_path)).toBe(true);
	});

	it('rejects uploads missing a file or transaction id', async () => {
		const noFile = await callHandler({
			handler: uploadAttachment,
			db: testDb.db,
			method: 'POST',
			request: new Request('http://localhost/api/attachments', {
				method: 'POST',
				body: uploadForm({ withFile: false })
			})
		});
		expect(noFile.status).toBe(400);
		expect((await readJson(noFile)).error.message).toBe('No file provided');

		const noTx = await callHandler({
			handler: uploadAttachment,
			db: testDb.db,
			method: 'POST',
			request: new Request('http://localhost/api/attachments', {
				method: 'POST',
				body: uploadForm({ transactionId: null })
			})
		});
		expect(noTx.status).toBe(400);
		expect((await readJson(noTx)).error.message).toBe('Transaction ID is required');
	});

	it('returns 500 for upload failures such as invalid transactions or filesystem errors', async () => {
		const badTx = await callHandler({
			handler: uploadAttachment,
			db: testDb.db,
			method: 'POST',
			request: new Request('http://localhost/api/attachments', {
				method: 'POST',
				body: uploadForm({ transactionId: '99999' })
			})
		});
		expect(badTx.status).toBe(500);
		expect((await readJson(badTx)).error.message).toBe('Failed to upload file');

		const blocker = join(uploadDir, 'not-a-directory');
		writeFileSync(blocker, 'x');
		process.env.UPLOAD_DIR = blocker;
		const fsError = await callHandler({
			handler: uploadAttachment,
			db: testDb.db,
			method: 'POST',
			request: new Request('http://localhost/api/attachments', {
				method: 'POST',
				body: uploadForm()
			})
		});
		expect(fsError.status).toBe(500);
	});

	it('serves attachment contents with download headers and handles missing records or files', async () => {
		const upload = await callHandler({
			handler: uploadAttachment,
			db: testDb.db,
			method: 'POST',
			request: new Request('http://localhost/api/attachments', {
				method: 'POST',
				body: uploadForm()
			})
		});
		const attachment = (await readJson(upload)).data;

		const response = await callHandler({
			handler: getAttachment,
			db: testDb.db,
			params: { id: String(attachment.id) }
		});
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toBe('application/pdf');
		expect(response.headers.get('content-disposition')).toBe('inline; filename="receipt.pdf"');
		expect(response.headers.get('content-length')).toBe('16');
		expect(await response.text()).toBe('receipt contents');

		unlinkSync(attachment.file_path);
		const missingFile = await callHandler({
			handler: getAttachment,
			db: testDb.db,
			params: { id: String(attachment.id) }
		});
		expect(missingFile.status).toBe(404);
		expect((await readJson(missingFile)).error.message).toBe('File not found on disk');

		const missingRecord = await callHandler({
			handler: getAttachment,
			db: testDb.db,
			params: { id: '99999' }
		});
		expect(missingRecord.status).toBe(404);
		expect((await readJson(missingRecord)).error.message).toBe('Attachment not found');

		const invalidId = await callHandler({
			handler: getAttachment,
			db: testDb.db,
			params: { id: 'abc' }
		});
		expect(invalidId.status).toBe(404);
	});

	it('does not unlink a file still referenced by a receipt record', async () => {
		const { ReceiptRepository } = await import('../../src/lib/server/repositories/receipts');
		const upload = await callHandler({
			handler: uploadAttachment,
			db: testDb.db,
			method: 'POST',
			request: new Request('http://localhost/api/attachments', {
				method: 'POST',
				body: uploadForm()
			})
		});
		const attachment = (await readJson(upload)).data;
		await new ReceiptRepository(testDb.db).create({
			filename: 'receipt.pdf',
			file_path: attachment.file_path,
			mime_type: 'application/pdf',
			file_size: 16,
			status: 'confirmed',
			matched_transaction_id: transactionId
		});
		const response = await callHandler({
			handler: deleteAttachment,
			db: testDb.db,
			params: { id: String(attachment.id) },
			method: 'DELETE'
		});
		expect(response.status).toBe(200);
		expect(existsSync(attachment.file_path)).toBe(true);
		expect(await new AttachmentRepository(testDb.db).findById(attachment.id)).toBeNull();
	});

	it('deletes attachment files and records', async () => {
		const upload = await callHandler({
			handler: uploadAttachment,
			db: testDb.db,
			method: 'POST',
			request: new Request('http://localhost/api/attachments', {
				method: 'POST',
				body: uploadForm()
			})
		});
		const attachment = (await readJson(upload)).data;
		expect(existsSync(attachment.file_path)).toBe(true);

		const response = await callHandler({
			handler: deleteAttachment,
			db: testDb.db,
			params: { id: String(attachment.id) },
			method: 'DELETE'
		});
		expect(response.status).toBe(200);
		expect((await readJson(response)).data).toEqual({ success: true });
		expect(existsSync(attachment.file_path)).toBe(false);
		expect(await new AttachmentRepository(testDb.db).findById(attachment.id)).toBeNull();

		const missing = await callHandler({
			handler: deleteAttachment,
			db: testDb.db,
			params: { id: String(attachment.id) },
			method: 'DELETE'
		});
		expect(missing.status).toBe(404);
	});

	it('deletes the record even if the file is already gone, and reports DB failures', async () => {
		const repo = new AttachmentRepository(testDb.db);
		const attachment = await repo.create({
			transaction_id: transactionId,
			filename: 'missing.pdf',
			file_path: join(uploadDir, 'missing.pdf'),
			file_size: 5,
			mime_type: 'application/pdf'
		} as any);
		const response = await callHandler({
			handler: deleteAttachment,
			db: testDb.db,
			params: { id: String(attachment.id) },
			method: 'DELETE'
		});
		expect(response.status).toBe(200);
		expect(await repo.findById(attachment.id)).toBeNull();

		const getFailure = await callHandler({
			handler: getAttachment,
			db: null,
			params: { id: '1' }
		});
		expect(getFailure.status).toBe(500);
		expect((await readJson(getFailure)).error.message).toBe('Failed to get attachment');

		const deleteFailure = await callHandler({
			handler: deleteAttachment,
			db: null,
			params: { id: '1' },
			method: 'DELETE'
		});
		expect(deleteFailure.status).toBe(500);
		expect((await readJson(deleteFailure)).error.message).toBe('Failed to delete attachment');
	});
});
