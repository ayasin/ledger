import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { AccountRepository } from '$lib/server/repositories/accounts';
import { StatementExtractionService, StatementExtractionError } from '$lib/server/services/statement-extraction';
import { buildStatementPreviewRows } from '$lib/server/services/statement-import';
import { AiConfigError, AiProviderError, StructuredOutputError } from '$lib/server/services/ai';

export const POST: RequestHandler = async ({ locals, request }) => {
	try {
		const formData = await request.formData();
		const accountIdValue = formData.get('accountId');
		const accountId = Number(accountIdValue);
		if (!Number.isInteger(accountId) || accountId <= 0) {
			return json({ error: { message: 'Invalid account ID' } }, { status: 400 });
		}
		const file = formData.get('file');
		if (!(file instanceof File)) {
			return json({ error: { message: 'No statement PDF provided' } }, { status: 400 });
		}
		if (file.type && file.type !== 'application/pdf') {
			return json(
				{ error: { message: 'Only PDF bank or credit card statements are supported' } },
				{ status: 400 }
			);
		}

		const account = await new AccountRepository(locals.db).findById(accountId);
		if (!account) {
			return json({ error: { message: 'Account not found' } }, { status: 404 });
		}

		const buffer = Buffer.from(await file.arrayBuffer());
		const extraction = await new StatementExtractionService(locals.db).extractFromPdf(buffer, {
			accountName: account.name,
			accountCurrency: account.currency
		});
		const preview = await buildStatementPreviewRows(locals.db, account, extraction.transactions);

		return json({
			data: {
				model: extraction.model,
				...preview
			}
		});
	} catch (error) {
		if (error instanceof StatementExtractionError) {
			return json(
				{ error: { message: error.message, code: 'INVALID_STATEMENT' } },
				{ status: 400 }
			);
		}
		if (error instanceof AiConfigError) {
			return json(
				{ error: { message: error.message, code: 'AI_NOT_CONFIGURED' } },
				{ status: 400 }
			);
		}
		if (error instanceof AiProviderError) {
			return json(
				{ error: { message: error.message, code: 'AI_PROVIDER_ERROR' } },
				{ status: 502 }
			);
		}
		if (error instanceof StructuredOutputError) {
			return json(
				{ error: { message: error.message, code: 'AI_INVALID_RESPONSE' } },
				{ status: 502 }
			);
		}
		console.error('Failed to extract statement PDF:', error);
		return json(
			{
				error: {
					message: 'Failed to extract transactions from statement PDF',
					details: error instanceof Error ? error.message : String(error)
				}
			},
			{ status: 500 }
		);
	}
};
