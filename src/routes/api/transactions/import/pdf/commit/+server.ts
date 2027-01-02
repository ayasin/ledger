import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { AccountRepository } from '$lib/server/repositories/accounts';
import {
	MAX_STATEMENT_TRANSACTIONS,
	extractedStatementTransactionSchema,
	normalizeStatementTransaction
} from '$lib/server/services/statement-extraction';
import {
	statementTransactionToParsedRow
} from '$lib/server/services/statement-import';
import {
	importParsedRows,
	type ImportParsedEntry
} from '$lib/server/services/import-transactions';
import { z } from 'zod';

const commitStatementSchema = z.object({
	accountId: z.number().int().positive(),
	transactions: z
		.array(extractedStatementTransactionSchema)
		.min(1)
		.max(MAX_STATEMENT_TRANSACTIONS),
	enrichWithAi: z.boolean().optional()
});

export const POST: RequestHandler = async ({ locals, request }) => {
	try {
		const body = commitStatementSchema.parse(await request.json());
		const account = await new AccountRepository(locals.db).findById(body.accountId);
		if (!account) {
			return json({ error: { message: 'Account not found' } }, { status: 404 });
		}

		const entries: ImportParsedEntry[] = body.transactions.map((transaction, index) => {
			const normalized = normalizeStatementTransaction(transaction, account.currency);
			return {
				rowNumber: index + 1,
				parsed: statementTransactionToParsedRow(normalized)
			};
		});
		const result = await importParsedRows(locals.db, body.accountId, entries, {
			enrichWithAi: body.enrichWithAi
		});

		return json({ data: result });
	} catch (error) {
		if (error instanceof z.ZodError) {
			return json(
				{
					error: {
						message: 'Invalid statement import data',
						details: error.issues
					}
				},
				{ status: 400 }
			);
		}
		console.error('Failed to import statement transactions:', error);
		return json(
			{
				error: {
					message: 'Failed to import statement transactions',
					details: error instanceof Error ? error.message : String(error)
				}
			},
			{ status: 500 }
		);
	}
};
