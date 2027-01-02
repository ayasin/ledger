// Domain types and enum values for the SQLite schema.
// The actual schema SQL lives in migrations/0001_initial.sql.

export const accountTypes = [
	'asset',
	'liability',
	'equity',
	'revenue',
	'expense'
] as const;

export const accountStatuses = ['active', 'inactive'] as const;
export const transactionStatuses = ['draft', 'posted', 'void'] as const;

export type AccountType = (typeof accountTypes)[number];
export type AccountStatus = (typeof accountStatuses)[number];
export type TransactionStatus = (typeof transactionStatuses)[number];

export interface User {
	id: number;
	email: string;
	password_hash: string;
	name: string;
	is_active: boolean;
	created_at: Date;
	updated_at: Date;
}

export interface NewUser {
	id?: number;
	email: string;
	password_hash: string;
	name: string;
	is_active?: boolean;
	created_at?: Date;
	updated_at?: Date;
}

export interface AiSettings {
	id: number;
	enabled: boolean;
	base_url: string;
	model: string;
	created_at: Date;
	updated_at: Date;
}

export interface Account {
	id: number;
	code: string;
	name: string;
	type: AccountType;
	description: string | null;
	parent_id: number | null;
	currency: string;
	status: AccountStatus;
	created_at: Date;
	updated_at: Date;
}

export interface NewAccount {
	id?: number;
	code: string;
	name: string;
	type: AccountType;
	description?: string | null;
	parent_id?: number | null;
	currency?: string;
	status?: AccountStatus;
	created_at?: Date;
	updated_at?: Date;
}

export interface Category {
	id: number;
	name: string;
	description: string | null;
	type: AccountType | null;
	parent_id: number | null;
	color: string | null;
	budget_amount_cents: number | null;
	status: AccountStatus;
	created_at: Date;
	updated_at: Date;
}

export interface NewCategory {
	id?: number;
	name: string;
	description?: string | null;
	type?: AccountType | null;
	parent_id?: number | null;
	color?: string | null;
	budget_amount_cents?: number | null;
	status?: AccountStatus;
	created_at?: Date;
	updated_at?: Date;
}

export interface Transaction {
	id: number;
	transaction_date: Date;
	posting_date: Date | null;
	account_id: number;
	counterparty: string | null;
	total_cents: number;
	receipt_currency: string | null;
	receipt_total_cents: number | null;
	exchange_rate_thousandths: number | null;
	reference: string | null;
	memo: string | null;
	status: TransactionStatus;
	created_at: Date;
	updated_at: Date;
}

export interface NewTransaction {
	id?: number;
	transaction_date: Date;
	posting_date?: Date | null;
	account_id: number;
	counterparty?: string | null;
	total_cents: number;
	receipt_currency?: string | null;
	receipt_total_cents?: number | null;
	exchange_rate_thousandths?: number | null;
	reference?: string | null;
	memo?: string | null;
	status?: TransactionStatus;
	created_at?: Date;
	updated_at?: Date;
}

export interface TransactionLine {
	id: number;
	transaction_id: number;
	category_id: number | null;
	description: string | null;
	amount_cents: number;
	original_amount_cents: number | null;
	original_currency: string | null;
	exchange_rate_thousandths: number | null;
	created_at: Date;
	updated_at: Date;
}

export interface NewTransactionLine {
	id?: number;
	transaction_id: number;
	category_id?: number | null;
	description?: string | null;
	amount_cents: number;
	original_amount_cents?: number | null;
	original_currency?: string | null;
	exchange_rate_thousandths?: number | null;
	created_at?: Date;
	updated_at?: Date;
}

export interface Tag {
	id: number;
	name: string;
	color: string | null;
	created_at: Date;
	updated_at: Date;
}

export interface NewTag {
	id?: number;
	name: string;
	color?: string | null;
	created_at?: Date;
	updated_at?: Date;
}

export interface Attachment {
	id: number;
	transaction_id: number;
	filename: string;
	file_path: string;
	file_size: number;
	mime_type: string;
	description: string | null;
	created_at: Date;
	updated_at: Date;
}

export interface NewAttachment {
	id?: number;
	transaction_id: number;
	filename: string;
	file_path: string;
	file_size: number;
	mime_type: string;
	description?: string | null;
	created_at?: Date;
	updated_at?: Date;
}

export const receiptStatuses = ['uploaded', 'analyzed', 'confirmed', 'failed'] as const;
export type ReceiptStatus = (typeof receiptStatuses)[number];

export interface Receipt {
	id: number;
	filename: string;
	file_path: string;
	mime_type: string;
	file_size: number;
	status: ReceiptStatus;
	extracted_json: string | null;
	matches_json: string | null;
	matched_transaction_id: number | null;
	error: string | null;
	created_at: Date;
	updated_at: Date;
}

export interface NewReceipt {
	id?: number;
	filename: string;
	file_path: string;
	mime_type: string;
	file_size: number;
	status?: ReceiptStatus;
	extracted_json?: string | null;
	matches_json?: string | null;
	matched_transaction_id?: number | null;
	error?: string | null;
	created_at?: Date;
	updated_at?: Date;
}

export const receiptItemStatuses = ['pending', 'confirmed'] as const;
export type ReceiptItemStatus = (typeof receiptItemStatuses)[number];

export interface ReceiptItem {
	id: number;
	receipt_id: number;
	item_index: number;
	extracted_json: string | null;
	matches_json: string | null;
	matched_transaction_id: number | null;
	status: ReceiptItemStatus;
	created_at: Date;
	updated_at: Date;
}

export interface NewReceiptItem {
	id?: number;
	receipt_id: number;
	item_index: number;
	extracted_json?: string | null;
	matches_json?: string | null;
	matched_transaction_id?: number | null;
	status?: ReceiptItemStatus;
	created_at?: Date;
	updated_at?: Date;
}

export const aiAnalysisStatuses = ['pending', 'processing', 'complete', 'failed'] as const;
export type AiAnalysisStatus = (typeof aiAnalysisStatuses)[number];

export interface AiTransactionAnalysis {
	id: number;
	transaction_id: number;
	status: AiAnalysisStatus;
	suggestions_json: string | null;
	model: string | null;
	error: string | null;
	attempts: number;
	processing_started_at: Date | null;
	next_attempt_at: Date | null;
	approved_at: Date | null;
	created_at: Date;
	updated_at: Date;
}

export const transactionLinkRelationships = [
	'fee_for',
	'refund_for',
	'transfer_pair',
	'other'
] as const;
export type TransactionLinkRelationship = (typeof transactionLinkRelationships)[number];

export interface TransactionLink {
	id: number;
	transaction_id: number;
	related_transaction_id: number;
	relationship: TransactionLinkRelationship;
	source: 'ai' | 'manual';
	created_at: Date;
	updated_at: Date;
}

export interface NewTransactionLink {
	id?: number;
	transaction_id: number;
	related_transaction_id: number;
	relationship: TransactionLinkRelationship;
	source?: 'ai' | 'manual';
	created_at?: Date;
	updated_at?: Date;
}
