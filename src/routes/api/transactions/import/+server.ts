import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { buildFieldToColumn, parseImportRow } from '$lib/server/services/import-parsing';
import {
	importParsedRows,
	type ImportParsedEntry
} from '$lib/server/services/import-transactions';
import { z } from 'zod';

const importSchema = z.object({
	accountId: z.number().int().positive(),
	columnMapping: z.record(z.string(), z.string()),
	rows: z.array(z.array(z.string())),
	hasHeader: z.boolean(),
	enrichWithAi: z.boolean().optional()
});

export const POST: RequestHandler = async ({ locals, request }) => {
	try {
		const body = await request.json();
		const { accountId, columnMapping, rows, enrichWithAi } = importSchema.parse(body);

		const fieldToColumn = buildFieldToColumn(columnMapping);
		const entries: ImportParsedEntry[] = rows.map((row, index) => {
			const parsed = parseImportRow(row, fieldToColumn);
			return parsed.ok
				? { rowNumber: index + 1, parsed: parsed.data }
				: { rowNumber: index + 1, parsed: null, error: parsed.error };
		});

		const result = await importParsedRows(locals.db, accountId, entries, { enrichWithAi });

		return json({
			data: result
		});
	} catch (error) {
		if (error instanceof z.ZodError) {
			return json(
				{
					error: {
						message: 'Invalid import data',
						details: error.issues
					}
				},
				{ status: 400 }
			);
		}

		console.error('Failed to import transactions:', error);
		return json(
			{
				error: {
					message: 'Failed to import transactions',
					details: error instanceof Error ? error.message : String(error)
				}
			},
			{ status: 500 }
		);
	}
};
