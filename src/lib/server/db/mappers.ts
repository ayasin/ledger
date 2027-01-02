import type {
	Account,
	AccountStatus,
	AccountType,
	AiSettings,
	AiTransactionAnalysis,
	Attachment,
	Category,
	Receipt,
	ReceiptItem,
	Tag,
	Transaction,
	TransactionLine,
	TransactionLink,
	TransactionStatus,
	User
} from './schema';

export interface UserRow {
	id: number;
	email: string;
	password_hash: string;
	name: string;
	is_active: number;
	created_at: number;
	updated_at: number;
}

export interface AccountRow {
	id: number;
	code: string;
	name: string;
	type: string;
	description: string | null;
	parent_id: number | null;
	currency: string;
	status: string;
	created_at: number;
	updated_at: number;
}

export interface CategoryRow {
	id: number;
	name: string;
	description: string | null;
	type: string | null;
	parent_id: number | null;
	color: string | null;
	budget_amount_cents: number | null;
	status: string;
	created_at: number;
	updated_at: number;
}

export interface TransactionRow {
	id: number;
	transaction_date: number;
	posting_date: number | null;
	account_id: number;
	counterparty: string | null;
	total_cents: number;
	receipt_currency: string | null;
	receipt_total_cents: number | null;
	exchange_rate_thousandths: number | null;
	reference: string | null;
	memo: string | null;
	status: string;
	created_at: number;
	updated_at: number;
}

export interface TransactionLineRow {
	id: number;
	transaction_id: number;
	category_id: number | null;
	description: string | null;
	amount_cents: number;
	original_amount_cents: number | null;
	original_currency: string | null;
	exchange_rate_thousandths: number | null;
	created_at: number;
	updated_at: number;
}

export interface TagRow {
	id: number;
	name: string;
	color: string | null;
	created_at: number;
	updated_at: number;
}

export interface AttachmentRow {
	id: number;
	transaction_id: number;
	filename: string;
	file_path: string;
	file_size: number;
	mime_type: string;
	description: string | null;
	created_at: number;
	updated_at: number;
}

export interface AiSettingsRow {
	id: number;
	enabled: number;
	base_url: string;
	model: string;
	created_at: number;
	updated_at: number;
}

export interface ReceiptRow {
	id: number;
	filename: string;
	file_path: string;
	mime_type: string;
	file_size: number;
	status: string;
	extracted_json: string | null;
	matches_json: string | null;
	matched_transaction_id: number | null;
	error: string | null;
	created_at: number;
	updated_at: number;
}

export interface ReceiptItemRow {
	id: number;
	receipt_id: number;
	item_index: number;
	extracted_json: string | null;
	matches_json: string | null;
	matched_transaction_id: number | null;
	status: string;
	created_at: number;
	updated_at: number;
}

export interface AiTransactionAnalysisRow {
	id: number;
	transaction_id: number;
	status: string;
	suggestions_json: string | null;
	model: string | null;
	error: string | null;
	attempts: number;
	processing_started_at: number | null;
	next_attempt_at: number | null;
	approved_at: number | null;
	created_at: number;
	updated_at: number;
}

export interface TransactionLinkRow {
	id: number;
	transaction_id: number;
	related_transaction_id: number;
	relationship: string;
	source: string;
	created_at: number;
	updated_at: number;
}

export function toUnixSeconds(value: Date): number {
	return Math.floor(value.getTime() / 1000);
}

export function toNullableUnixSeconds(value: Date | null | undefined): number | null {
	return value === null || value === undefined ? null : toUnixSeconds(value);
}

export function fromUnixSeconds(value: number): Date {
	return new Date(value * 1000);
}

export function fromNullableUnixSeconds(value: number | null): Date | null {
	return value === null ? null : fromUnixSeconds(value);
}

export function mapUser(row: UserRow): User {
	return {
		id: row.id,
		email: row.email,
		password_hash: row.password_hash,
		name: row.name,
		is_active: Boolean(row.is_active),
		created_at: fromUnixSeconds(row.created_at),
		updated_at: fromUnixSeconds(row.updated_at)
	};
}

export function mapAccount(row: AccountRow): Account {
	return {
		id: row.id,
		code: row.code,
		name: row.name,
		type: row.type as AccountType,
		description: row.description,
		parent_id: row.parent_id,
		currency: row.currency,
		status: row.status as AccountStatus,
		created_at: fromUnixSeconds(row.created_at),
		updated_at: fromUnixSeconds(row.updated_at)
	};
}

export function mapCategory(row: CategoryRow): Category {
	return {
		id: row.id,
		name: row.name,
		description: row.description,
		type: row.type as AccountType | null,
		parent_id: row.parent_id,
		color: row.color,
		budget_amount_cents: row.budget_amount_cents,
		status: row.status as AccountStatus,
		created_at: fromUnixSeconds(row.created_at),
		updated_at: fromUnixSeconds(row.updated_at)
	};
}

export function mapTransaction(row: TransactionRow): Transaction {
	return {
		id: row.id,
		transaction_date: fromUnixSeconds(row.transaction_date),
		posting_date: fromNullableUnixSeconds(row.posting_date),
		account_id: row.account_id,
		counterparty: row.counterparty,
		total_cents: row.total_cents,
		receipt_currency: row.receipt_currency,
		receipt_total_cents: row.receipt_total_cents,
		exchange_rate_thousandths: row.exchange_rate_thousandths,
		reference: row.reference,
		memo: row.memo,
		status: row.status as TransactionStatus,
		created_at: fromUnixSeconds(row.created_at),
		updated_at: fromUnixSeconds(row.updated_at)
	};
}

export function mapTransactionLine(row: TransactionLineRow): TransactionLine {
	return {
		id: row.id,
		transaction_id: row.transaction_id,
		category_id: row.category_id,
		description: row.description,
		amount_cents: row.amount_cents,
		original_amount_cents: row.original_amount_cents,
		original_currency: row.original_currency,
		exchange_rate_thousandths: row.exchange_rate_thousandths,
		created_at: fromUnixSeconds(row.created_at),
		updated_at: fromUnixSeconds(row.updated_at)
	};
}

export function mapTag(row: TagRow): Tag {
	return {
		id: row.id,
		name: row.name,
		color: row.color,
		created_at: fromUnixSeconds(row.created_at),
		updated_at: fromUnixSeconds(row.updated_at)
	};
}

export function mapAttachment(row: AttachmentRow): Attachment {
	return {
		id: row.id,
		transaction_id: row.transaction_id,
		filename: row.filename,
		file_path: row.file_path,
		file_size: row.file_size,
		mime_type: row.mime_type,
		description: row.description,
		created_at: fromUnixSeconds(row.created_at),
		updated_at: fromUnixSeconds(row.updated_at)
	};
}

export function mapAiSettings(row: AiSettingsRow): AiSettings {
	return {
		id: row.id,
		enabled: Boolean(row.enabled),
		base_url: row.base_url,
		model: row.model,
		created_at: fromUnixSeconds(row.created_at),
		updated_at: fromUnixSeconds(row.updated_at)
	};
}

export function mapReceipt(row: ReceiptRow): Receipt {
	return {
		id: row.id,
		filename: row.filename,
		file_path: row.file_path,
		mime_type: row.mime_type,
		file_size: row.file_size,
		status: row.status as Receipt['status'],
		extracted_json: row.extracted_json,
		matches_json: row.matches_json,
		matched_transaction_id: row.matched_transaction_id,
		error: row.error,
		created_at: fromUnixSeconds(row.created_at),
		updated_at: fromUnixSeconds(row.updated_at)
	};
}

export function mapReceiptItem(row: ReceiptItemRow): ReceiptItem {
	return {
		id: row.id,
		receipt_id: row.receipt_id,
		item_index: row.item_index,
		extracted_json: row.extracted_json,
		matches_json: row.matches_json,
		matched_transaction_id: row.matched_transaction_id,
		status: row.status as ReceiptItem['status'],
		created_at: fromUnixSeconds(row.created_at),
		updated_at: fromUnixSeconds(row.updated_at)
	};
}

export function mapAiTransactionAnalysis(row: AiTransactionAnalysisRow): AiTransactionAnalysis {
	return {
		id: row.id,
		transaction_id: row.transaction_id,
		status: row.status as AiTransactionAnalysis['status'],
		suggestions_json: row.suggestions_json,
		model: row.model,
		error: row.error,
		attempts: row.attempts,
		processing_started_at: fromNullableUnixSeconds(row.processing_started_at),
		next_attempt_at: fromNullableUnixSeconds(row.next_attempt_at),
		approved_at: fromNullableUnixSeconds(row.approved_at ?? null),
		created_at: fromUnixSeconds(row.created_at),
		updated_at: fromUnixSeconds(row.updated_at)
	};
}

export function mapTransactionLink(row: TransactionLinkRow): TransactionLink {
	return {
		id: row.id,
		transaction_id: row.transaction_id,
		related_transaction_id: row.related_transaction_id,
		relationship: row.relationship as TransactionLink['relationship'],
		source: row.source as TransactionLink['source'],
		created_at: fromUnixSeconds(row.created_at),
		updated_at: fromUnixSeconds(row.updated_at)
	};
}
