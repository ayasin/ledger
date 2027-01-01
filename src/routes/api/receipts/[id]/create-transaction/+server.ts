import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import {
	ReceiptError,
	ReceiptPartialCreateError,
	ReceiptService
} from '$lib/server/services/receipts';
import { createTransactionSchema } from '$lib/server/services/validation';
import { ZodError } from 'zod';

export const POST: RequestHandler = async ({ locals, params, request }) => {
	const id = parseInt(params.id, 10);
	if (Number.isNaN(id)) return json({ error: { message: 'Invalid receipt ID' } }, { status: 400 });
	try {
		const body = await request.json();
		const { lines, ...transactionData } = createTransactionSchema.parse(body);
		const result = await new ReceiptService(locals.db).createTransactionFromReceipt(
			id,
			transactionData,
			lines
		);
		return json({ data: result }, { status: 201 });
	} catch (error) {
		if (error instanceof ZodError) {
			return json(
				{ error: { message: 'Validation failed', details: error.issues } },
				{ status: 400 }
			);
		}
		if (error instanceof ReceiptPartialCreateError) {
			return json(
				{
					error: {
						message: error.message,
						code: 'RECEIPT_ATTACH_FAILED',
						details: { transaction_id: error.transactionId }
					}
				},
				{ status: 500 }
			);
		}
		if (error instanceof ReceiptError) {
			return json({ error: { message: error.message, code: error.code } }, { status: error.status });
		}
		console.error('Failed to create transaction from receipt:', error);
		return json(
			{
				error: {
					message: 'Failed to create transaction from receipt',
					details: error instanceof Error ? error.message : String(error)
				}
			},
			{ status: 500 }
		);
	}
};
