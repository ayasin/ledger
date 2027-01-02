import type { Database } from '$lib/server/db';
import type { Account } from '$lib/server/db/schema';
import { AiConfigError, AiProviderError, StructuredOutputError } from '$lib/server/services/ai';
import type { ParsedImportRow } from '$lib/server/services/import-parsing';
import {
	ImportMatchService,
	type ImportLikelyReceiptMatch
} from '$lib/server/services/import-matching';
import {
	ExistingTransactionMatchService,
	type ExistingTransactionMatch
} from '$lib/server/services/statement-matching';
import {
	StatementExtractionError,
	type ExtractedStatementTransaction
} from '$lib/server/services/statement-extraction';

export interface StatementPreviewRow {
	index: number;
	row_number: number;
	transaction: ExtractedStatementTransaction;
	existing_matches: ExistingTransactionMatch[];
	likely_receipt_matches: ImportLikelyReceiptMatch[];
	suggested_skip: boolean;
}

export interface StatementPreviewSummary {
	total_transactions: number;
	rows_with_existing_matches: number;
	rows_with_high_confidence_existing_matches: number;
	rows_with_receipt_matches: number;
}

export function parseStatementTransactionDate(value: string): Date {
	return new Date(`${value}T00:00:00.000Z`);
}

export function statementTransactionToParsedRow(
	transaction: ExtractedStatementTransaction
): ParsedImportRow {
	return {
		transaction_date: parseStatementTransactionDate(transaction.transaction_date),
		amount_cents: transaction.amount_cents,
		counterparty: transaction.counterparty,
		receipt_currency: transaction.receipt_currency ?? '',
		receipt_total_cents: transaction.receipt_total_cents,
		exchange_rate_thousandths: transaction.exchange_rate_thousandths,
		reference: transaction.reference,
		memo: transaction.memo,
		category_name: transaction.category_name ?? '',
		tags: [],
		description: transaction.description
	};
}

export async function buildStatementPreviewRows(
	db: Database,
	account: Account,
	transactions: ExtractedStatementTransaction[]
): Promise<{ rows: StatementPreviewRow[]; summary: StatementPreviewSummary }> {
	const existingMatchService = new ExistingTransactionMatchService(db);
	const receiptMatchService = new ImportMatchService(db);

	const rows: StatementPreviewRow[] = [];
	for (let index = 0; index < transactions.length; index++) {
		const transaction = transactions[index];
		const parsed = statementTransactionToParsedRow(transaction);
		const existingMatches = await existingMatchService.findMatches(
			{
				transaction_date: parsed.transaction_date,
				amount_cents: parsed.amount_cents,
				counterparty: parsed.counterparty,
				reference: parsed.reference
			},
			account
		);
		const receiptMatches = await receiptMatchService.findLikelyMatches(parsed, account);
		rows.push({
			index,
			row_number: index + 1,
			transaction,
			existing_matches: existingMatches,
			likely_receipt_matches: receiptMatches,
			suggested_skip: existingMatches.some((match) => match.confidence === 'high')
		});
	}

	return {
		rows,
		summary: {
			total_transactions: rows.length,
			rows_with_existing_matches: rows.filter((row) => row.existing_matches.length > 0).length,
			rows_with_high_confidence_existing_matches: rows.filter((row) =>
				row.existing_matches.some((match) => match.confidence === 'high')
			).length,
			rows_with_receipt_matches: rows.filter((row) => row.likely_receipt_matches.length > 0)
				.length
		}
	};
}

export function mapStatementExtractionError(error: unknown): {
	status: number;
	error: { message: string; code?: string };
} {
	if (error instanceof StatementExtractionError) {
		return { status: 400, error: { message: error.message, code: 'INVALID_STATEMENT' } };
	}
	if (error instanceof AiConfigError) {
		return { status: 400, error: { message: error.message, code: 'AI_NOT_CONFIGURED' } };
	}
	if (error instanceof AiProviderError) {
		return { status: 502, error: { message: error.message, code: 'AI_PROVIDER_ERROR' } };
	}
	if (error instanceof StructuredOutputError) {
		return { status: 502, error: { message: error.message, code: 'AI_INVALID_RESPONSE' } };
	}
	return {
		status: 500,
		error: {
			message: 'Failed to extract transactions from statement PDF',
			...(error instanceof Error ? { message: `Failed to extract transactions from statement PDF: ${error.message}` } : {})
		}
	};
}
