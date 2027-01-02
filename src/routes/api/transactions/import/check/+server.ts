import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { AccountRepository } from '$lib/server/repositories/accounts';
import { buildFieldToColumn, parseImportRow } from '$lib/server/services/import-parsing';
import { ImportMatchService } from '$lib/server/services/import-matching';
import { z, ZodError } from 'zod';

const checkImportSchema = z.object({
	accountId: z.number().int().positive(),
	columnMapping: z.record(z.string(), z.string()),
	rows: z.array(z.array(z.string())),
	hasHeader: z.boolean().optional()
});

export const POST: RequestHandler = async ({ locals, request }) => {
	try {
		const body = checkImportSchema.parse(await request.json());
		const accountRepo = new AccountRepository(locals.db);
		const account = await accountRepo.findById(body.accountId);
		if (!account) {
			return json({ error: { message: 'Account not found' } }, { status: 404 });
		}

		const fieldToColumn = buildFieldToColumn(body.columnMapping);
		const matchService = new ImportMatchService(locals.db);
		const checkedRows = [];

		for (let index = 0; index < body.rows.length; index++) {
			const parsed = parseImportRow(body.rows[index], fieldToColumn);
			if (!parsed.ok) {
				checkedRows.push({
					row_index: index,
					row_number: index + 1,
					parsed: null,
					error: parsed.error,
					likely_matches: []
				});
				continue;
			}
			const likelyMatches = await matchService.findLikelyMatches(parsed.data, account);
			checkedRows.push({
				row_index: index,
				row_number: index + 1,
				parsed: {
					transaction_date: parsed.data.transaction_date.toISOString(),
					counterparty: parsed.data.counterparty,
					amount_cents: parsed.data.amount_cents,
					currency: account.currency,
					receipt_currency: parsed.data.receipt_currency || null,
					receipt_total_cents: parsed.data.receipt_total_cents,
					category_name: parsed.data.category_name,
					tags: parsed.data.tags,
					description: parsed.data.description
				},
				error: null,
				likely_matches: likelyMatches
			});
		}

		const matchedRows = checkedRows.filter((row) => row.likely_matches.length > 0).length;
		const invalidRows = checkedRows.filter((row) => row.error !== null).length;
		const validRows = checkedRows.length - invalidRows;

		return json({
			data: {
				rows: checkedRows,
				summary: {
					total_rows: checkedRows.length,
					valid_rows: validRows,
					invalid_rows: invalidRows,
					rows_with_likely_matches: matchedRows,
					rows_without_likely_matches: validRows - matchedRows
				}
			}
		});
	} catch (error) {
		if (error instanceof ZodError) {
			return json(
				{ error: { message: 'Invalid import data', details: error.issues } },
				{ status: 400 }
			);
		}
		console.error('Failed to check imported transactions for matches:', error);
		return json(
			{
				error: {
					message: 'Failed to check imported transactions for matches',
					details: error instanceof Error ? error.message : String(error)
				}
			},
			{ status: 500 }
		);
	}
};
