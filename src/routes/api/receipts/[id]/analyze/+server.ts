import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { ReceiptError, ReceiptService } from '$lib/server/services/receipts';
import { ReceiptExtractionError } from '$lib/server/services/receipt-extraction';
import { AiConfigError, AiProviderError, StructuredOutputError } from '$lib/server/services/ai';

export const POST: RequestHandler = async ({ locals, params }) => {
	const id = parseInt(params.id, 10);
	if (Number.isNaN(id)) return json({ error: { message: 'Invalid receipt ID' } }, { status: 400 });
	try {
		const receipt = await new ReceiptService(locals.db).analyzeReceipt(id);
		return json({ data: receipt });
	} catch (error) {
		if (error instanceof ReceiptError) {
			return json({ error: { message: error.message, code: error.code } }, { status: error.status });
		}
		if (error instanceof ReceiptExtractionError) {
			return json(
				{ error: { message: error.message, code: 'INVALID_RECEIPT' } },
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
		console.error('Failed to analyze receipt:', error);
		return json(
			{ error: { message: 'Failed to analyze receipt', details: error instanceof Error ? error.message : String(error) } },
			{ status: 500 }
		);
	}
};
