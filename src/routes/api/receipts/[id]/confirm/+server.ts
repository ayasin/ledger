import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { ReceiptError, ReceiptService } from '$lib/server/services/receipts';
import { z, ZodError } from 'zod';

const confirmSchema = z.object({
	transaction_id: z.number().int().positive(),
	item_id: z.number().int().positive().optional()
});

export const POST: RequestHandler = async ({ locals, params, request }) => {
	const id = parseInt(params.id, 10);
	if (Number.isNaN(id)) return json({ error: { message: 'Invalid receipt ID' } }, { status: 400 });
	try {
		const body = confirmSchema.parse(await request.json());
		const receipt = await new ReceiptService(locals.db).confirmReceipt(
			id,
			body.transaction_id,
			body.item_id
		);
		return json({ data: receipt });
	} catch (error) {
		if (error instanceof ZodError) {
			return json(
				{ error: { message: 'Validation failed', details: error.issues } },
				{ status: 400 }
			);
		}
		if (error instanceof ReceiptError) {
			return json({ error: { message: error.message, code: error.code } }, { status: error.status });
		}
		console.error('Failed to confirm receipt:', error);
		return json(
			{ error: { message: 'Failed to confirm receipt', details: error instanceof Error ? error.message : String(error) } },
			{ status: 500 }
		);
	}
};
