import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Database } from '$lib/server/db';
import { AttachmentRepository } from '$lib/server/repositories/attachments';
import { ReceiptRepository } from '$lib/server/repositories/receipts';
import { TransactionRepository } from '$lib/server/repositories/transactions';
import type { NewTransaction, Receipt, ReceiptStatus } from '$lib/server/db/schema';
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
	'image/webp': 'webp'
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

export interface ReceiptView {
	id: number;
	filename: string;
	mimeType: string;
	fileSize: number;
	status: ReceiptStatus;
	extracted: ExtractedReceipt | null;
	matches: ReceiptMatch[] | null;
	matchedTransactionId: number | null;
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
		buffer.subarray(8, 12).toString('ascii') === 'WEBP'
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

export function toReceiptView(receipt: Receipt): ReceiptView {
	return {
		id: receipt.id,
		filename: receipt.filename,
		mimeType: receipt.mime_type,
		fileSize: receipt.file_size,
		status: receipt.status,
		extracted: parseJson<ExtractedReceipt>(receipt.extracted_json),
		matches: parseJson<ReceiptMatch[]>(receipt.matches_json),
		matchedTransactionId: receipt.matched_transaction_id,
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

	async createReceipt(input: {
		filename: string;
		mimeType: string;
		buffer: Buffer;
	}): Promise<ReceiptView> {
		const ext = ALLOWED_TYPES[input.mimeType];
		if (!ext) {
			throw new ReceiptError('Only JPEG, PNG, and WebP receipt images are supported', 400);
		}
		if (input.buffer.length === 0) {
			throw new ReceiptError('Receipt file is empty', 400);
		}
		if (input.buffer.length > MAX_RECEIPT_SIZE) {
			throw new ReceiptError('Receipt image must be 10 MB or smaller', 400);
		}
		if (!matchesMagicBytes(input.buffer, input.mimeType)) {
			throw new ReceiptError('Receipt file contents do not match its image type', 400);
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
		return toReceiptView(receipt);
	}

	async listReceipts(status?: ReceiptStatus): Promise<ReceiptView[]> {
		const receipts = await this.repo.findAll({ status });
		return receipts.map(toReceiptView);
	}

	async getReceipt(id: number): Promise<ReceiptView> {
		const receipt = await this.repo.findById(id);
		if (!receipt) throw new ReceiptError('Receipt not found', 404, 'NOT_FOUND');
		return toReceiptView(receipt);
	}

	async analyzeReceipt(id: number): Promise<ReceiptView> {
		const receipt = await this.repo.findById(id);
		if (!receipt) throw new ReceiptError('Receipt not found', 404, 'NOT_FOUND');
		if (receipt.status === 'confirmed') {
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
			return toReceiptView(failed!);
		}

		analyzingReceiptIds.add(id);
		try {
			const { extracted } = await this.extractionService.extractFromImage(
				receipt.file_path,
				receipt.mime_type
			);
			const matches = await this.matchingService.findMatches(extracted);
			const updated = await this.repo.update(id, {
				status: 'analyzed',
				extracted_json: JSON.stringify(extracted),
				matches_json: JSON.stringify(matches),
				error: null
			});
			return toReceiptView(updated!);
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

	async confirmReceipt(id: number, transactionId: number): Promise<ReceiptView> {
		const receipt = await this.repo.findById(id);
		if (!receipt) throw new ReceiptError('Receipt not found', 404, 'NOT_FOUND');
		if (receipt.status === 'confirmed') {
			throw new ReceiptError('Receipt is already confirmed', 409, 'ALREADY_CONFIRMED');
		}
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
		const updated = await this.repo.update(id, {
			status: 'confirmed',
			matched_transaction_id: transactionId,
			error: null
		});
		return toReceiptView(updated!);
	}

	async createTransactionFromReceipt(
		id: number,
		data: NewTransaction,
		lines: TransactionLineInput[]
	): Promise<{ transaction: Awaited<ReturnType<TransactionRepository['create']>>; receipt: ReceiptView }> {
		const receipt = await this.repo.findById(id);
		if (!receipt) throw new ReceiptError('Receipt not found', 404, 'NOT_FOUND');
		if (receipt.status === 'confirmed') {
			throw new ReceiptError('Receipt is already confirmed', 409, 'ALREADY_CONFIRMED');
		}

		const transaction = await this.transactionRepo.create(data, lines);
		try {
			const view = await this.confirmReceipt(id, transaction.id);
			return { transaction, receipt: view };
		} catch (error) {
			throw new ReceiptPartialCreateError(transaction.id, error);
		}
	}

	async deleteReceipt(id: number): Promise<void> {
		const receipt = await this.repo.findById(id);
		if (!receipt) throw new ReceiptError('Receipt not found', 404, 'NOT_FOUND');
		if (receipt.status === 'confirmed') {
			const attachmentCount = await this.attachmentRepo.countByFilePath(receipt.file_path);
			if (attachmentCount > 0) {
				throw new ReceiptError(
					'Delete the linked attachment before deleting this confirmed receipt',
					409,
					'LINKED_ATTACHMENT'
				);
			}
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
		return { receipt: toReceiptView(receipt), buffer };
	}
}
