import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Database } from '$lib/server/db';
import { AttachmentRepository } from '$lib/server/repositories/attachments';
import { ReceiptRepository } from '$lib/server/repositories/receipts';
import { TransactionRepository } from '$lib/server/repositories/transactions';
import type { NewTransaction, Receipt, ReceiptItem, ReceiptStatus } from '$lib/server/db/schema';
import type { TransactionLineInput } from '$lib/server/services/accounting';
import { ReceiptExtractionService } from '$lib/server/services/receipt-extraction';
import {
	ReceiptMatchingService,
	type ExtractedReceipt,
	type ReceiptMatch
} from '$lib/server/services/receipt-matching';

const MAX_RECEIPT_SIZE = 10 * 1024 * 1024;
const ALLOWED_TYPES: Record<string, string> = {
	'image/jpeg': 'jpg',
	'image/png': 'png',
	'image/webp': 'webp',
	'application/pdf': 'pdf'
};

export class ReceiptError extends Error {
	constructor(
		message: string,
		public status = 400,
		public code?: string
	) {
		super(message);
		this.name = 'ReceiptError';
	}
}

export class ReceiptPartialCreateError extends Error {
	constructor(
		public transactionId: number,
		cause: unknown
	) {
		super(
			`Transaction #${transactionId} was created, but attaching the receipt failed: ${
				cause instanceof Error ? cause.message : String(cause)
			}`
		);
		this.name = 'ReceiptPartialCreateError';
	}
}

export interface ReceiptItemView {
	id: number;
	index: number;
	status: ReceiptItem['status'];
	extracted: ExtractedReceipt | null;
	matches: ReceiptMatch[] | null;
	matchedTransactionId: number | null;
}

export interface ReceiptView {
	id: number;
	filename: string;
	mimeType: string;
	fileSize: number;
	status: ReceiptStatus;
	items: ReceiptItemView[];
	error: string | null;
	createdAt: Date;
	updatedAt: Date;
}

function getReceiptUploadDir(): string {
	const uploadRoot = process.env.UPLOAD_DIR || './data/uploads';
	return join(uploadRoot, 'receipts');
}

const MAGIC_CHECKERS: Record<string, (buffer: Buffer) => boolean> = {
	'image/jpeg': (buffer) =>
		buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff,
	'image/png': (buffer) => {
		const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
		return buffer.length >= png.length && png.every((byte, index) => buffer[index] === byte);
	},
	'image/webp': (buffer) =>
		buffer.length >= 12 &&
		buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
		buffer.subarray(8, 12).toString('ascii') === 'WEBP',
	'application/pdf': (buffer) =>
		buffer.subarray(0, Math.min(buffer.length, 1024)).includes(Buffer.from('%PDF-'))
};

function matchesMagicBytes(buffer: Buffer, mimeType: string): boolean {
	return MAGIC_CHECKERS[mimeType]?.(buffer) ?? false;
}

function parseJson<T>(value: string | null): T | null {
	if (!value) return null;
	try {
		return JSON.parse(value) as T;
	} catch {
		return null;
	}
}

function toItemView(item: ReceiptItem): ReceiptItemView {
	return {
		id: item.id,
		index: item.item_index,
		status: item.status,
		extracted: parseJson<ExtractedReceipt>(item.extracted_json),
		matches: parseJson<ReceiptMatch[]>(item.matches_json),
		matchedTransactionId: item.matched_transaction_id
	};
}

export function toReceiptView(receipt: Receipt, items: ReceiptItem[] = []): ReceiptView {
	return {
		id: receipt.id,
		filename: receipt.filename,
		mimeType: receipt.mime_type,
		fileSize: receipt.file_size,
		status: receipt.status,
		items: items.map(toItemView),
		error: receipt.error,
		createdAt: receipt.created_at,
		updatedAt: receipt.updated_at
	};
}

const analyzingReceiptIds = new Set<number>();

export class ReceiptService {
	private repo: ReceiptRepository;
	private attachmentRepo: AttachmentRepository;
	private transactionRepo: TransactionRepository;
	private extractionService: ReceiptExtractionService;
	private matchingService: ReceiptMatchingService;

	constructor(db: Database, options: {
		extractionService?: ReceiptExtractionService;
		matchingService?: ReceiptMatchingService;
	} = {}) {
		this.repo = new ReceiptRepository(db);
		this.attachmentRepo = new AttachmentRepository(db);
		this.transactionRepo = new TransactionRepository(db);
		this.extractionService = options.extractionService ?? new ReceiptExtractionService(db);
		this.matchingService = options.matchingService ?? new ReceiptMatchingService(db);
	}

	private async getView(receipt: Receipt): Promise<ReceiptView> {
		const items = await this.repo.findItems(receipt.id);
		return toReceiptView(receipt, items);
	}

	async createReceipt(input: {
		filename: string;
		mimeType: string;
		buffer: Buffer;
	}): Promise<ReceiptView> {
		const ext = ALLOWED_TYPES[input.mimeType];
		if (!ext) {
			throw new ReceiptError('Only JPEG, PNG, WebP, and PDF receipts are supported', 400);
		}
		if (input.buffer.length === 0) {
			throw new ReceiptError('Receipt file is empty', 400);
		}
		if (input.buffer.length > MAX_RECEIPT_SIZE) {
			throw new ReceiptError('Receipt file must be 10 MB or smaller', 400);
		}
		if (!matchesMagicBytes(input.buffer, input.mimeType)) {
			throw new ReceiptError('Receipt file contents do not match its declared type', 400);
		}

		const uploadDir = getReceiptUploadDir();
		await mkdir(uploadDir, { recursive: true });
		const uniqueName = `${Date.now()}-${randomBytes(8).toString('hex')}.${ext}`;
		const filePath = join(uploadDir, uniqueName);
		await writeFile(filePath, input.buffer);

		const receipt = await this.repo.create({
			filename: input.filename || uniqueName,
			file_path: filePath,
			mime_type: input.mimeType,
			file_size: input.buffer.length,
			status: 'uploaded'
		});
		return toReceiptView(receipt, []);
	}

	async listReceipts(status?: ReceiptStatus): Promise<ReceiptView[]> {
		const receipts = await this.repo.findAll({ status });
		return Promise.all(receipts.map((receipt) => this.getView(receipt)));
	}

	async getReceipt(id: number): Promise<ReceiptView> {
		const receipt = await this.repo.findById(id);
		if (!receipt) throw new ReceiptError('Receipt not found', 404, 'NOT_FOUND');
		return this.getView(receipt);
	}

	async analyzeReceipt(id: number): Promise<ReceiptView> {
		const receipt = await this.repo.findById(id);
		if (!receipt) throw new ReceiptError('Receipt not found', 404, 'NOT_FOUND');
		const existingItems = await this.repo.findItems(id);
		if (receipt.status === 'confirmed' || existingItems.some((item) => item.status === 'confirmed')) {
			throw new ReceiptError('Confirmed receipts cannot be re-analyzed', 409, 'ALREADY_CONFIRMED');
		}
		if (analyzingReceiptIds.has(id)) {
			throw new ReceiptError('Receipt analysis is already in progress', 409, 'ANALYZING');
		}
		if (!existsSync(receipt.file_path)) {
			const failed = await this.repo.update(id, {
				status: 'failed',
				error: 'Receipt file not found on disk'
			});
			return this.getView(failed!);
		}

		analyzingReceiptIds.add(id);
		try {
			const extraction = await this.extractionService.extractFromFile(
				receipt.file_path,
				receipt.mime_type
			);
			const matchesByReceipt = await Promise.all(
				extraction.receipts.map((extracted) => this.matchingService.findMatches(extracted))
			);
			this.repo.deleteItems(id);
			await this.repo.createItems(
				id,
				extraction.receipts.map((extracted, index) => ({
					extracted_json: JSON.stringify(extracted),
					matches_json: JSON.stringify(matchesByReceipt[index])
				}))
			);
			const updated = await this.repo.update(id, {
				status: 'analyzed',
				error: null
			});
			return this.getView(updated!);
		} catch (error) {
			await this.repo.update(id, {
				status: 'failed',
				error: error instanceof Error ? error.message : String(error)
			});
			throw error;
		} finally {
			analyzingReceiptIds.delete(id);
		}
	}

	private async resolveItem(receiptId: number, itemId?: number) {
		const items = await this.repo.findItems(receiptId);
		if (items.length === 0) {
			throw new ReceiptError('Receipt has not been analyzed yet', 400, 'NOT_ANALYZED');
		}
		let item: ReceiptItem | null;
		if (itemId === undefined) {
			if (items.length !== 1) {
				throw new ReceiptError(
					'item_id is required when a receipt contains multiple items',
					400,
					'ITEM_REQUIRED'
				);
			}
			item = items[0];
		} else {
			item = await this.repo.findItem(receiptId, itemId);
			if (!item) throw new ReceiptError('Receipt item not found', 404, 'ITEM_NOT_FOUND');
		}
		if (item.status === 'confirmed') {
			throw new ReceiptError('Receipt item is already confirmed', 409, 'ALREADY_CONFIRMED');
		}
		return item;
	}

	async confirmReceipt(id: number, transactionId: number, itemId?: number): Promise<ReceiptView> {
		const receipt = await this.repo.findById(id);
		if (!receipt) throw new ReceiptError('Receipt not found', 404, 'NOT_FOUND');
		const item = await this.resolveItem(id, itemId);
		const transaction = await this.transactionRepo.findById(transactionId);
		if (!transaction) throw new ReceiptError('Transaction not found', 404, 'TRANSACTION_NOT_FOUND');

		await this.attachmentRepo.create({
			transaction_id: transactionId,
			filename: receipt.filename,
			file_path: receipt.file_path,
			file_size: receipt.file_size,
			mime_type: receipt.mime_type,
			description: 'Receipt'
		});
		await this.repo.updateItem(item.id, {
			matched_transaction_id: transactionId,
			status: 'confirmed'
		});
		const remaining = await this.repo.findItems(id);
		const allConfirmed = remaining.every((entry) => entry.status === 'confirmed');
		const updated = await this.repo.update(id, {
			status: allConfirmed ? 'confirmed' : 'analyzed',
			matched_transaction_id: allConfirmed ? transactionId : null,
			error: null
		});
		return this.getView(updated!);
	}

	async createTransactionFromReceipt(
		id: number,
		data: NewTransaction,
		lines: TransactionLineInput[],
		itemId?: number
	): Promise<{ transaction: Awaited<ReturnType<TransactionRepository['create']>>; receipt: ReceiptView }> {
		const receipt = await this.repo.findById(id);
		if (!receipt) throw new ReceiptError('Receipt not found', 404, 'NOT_FOUND');
		const item = await this.resolveItem(id, itemId);

		const transaction = await this.transactionRepo.create(data, lines);
		try {
			const view = await this.confirmReceipt(id, transaction.id, item.id);
			return { transaction, receipt: view };
		} catch (error) {
			throw new ReceiptPartialCreateError(transaction.id, error);
		}
	}

	async deleteReceipt(id: number): Promise<void> {
		const receipt = await this.repo.findById(id);
		if (!receipt) throw new ReceiptError('Receipt not found', 404, 'NOT_FOUND');
		const attachmentCount = await this.attachmentRepo.countByFilePath(receipt.file_path);
		if (attachmentCount > 0) {
			throw new ReceiptError(
				'Delete the linked attachment before deleting this receipt',
				409,
				'LINKED_ATTACHMENT'
			);
		}
		if (existsSync(receipt.file_path)) {
			await unlink(receipt.file_path);
		}
		await this.repo.delete(id);
	}

	async getReceiptFile(id: number): Promise<{ receipt: ReceiptView; buffer: Buffer }> {
		const receipt = await this.repo.findById(id);
		if (!receipt) throw new ReceiptError('Receipt not found', 404, 'NOT_FOUND');
		if (!existsSync(receipt.file_path)) {
			throw new ReceiptError('Receipt file not found on disk', 404, 'FILE_NOT_FOUND');
		}
		const buffer = await readFile(receipt.file_path);
		return { receipt: await this.getView(receipt), buffer };
	}
}
