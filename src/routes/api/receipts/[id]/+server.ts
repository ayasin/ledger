import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { ReceiptError, ReceiptService } from '$lib/server/services/receipts';

function parseId(id: string): number | null {
	const parsed = parseInt(id, 10);
	return Number.isNaN(parsed) ? null : parsed;
}

export const GET: RequestHandler = async ({ locals, params }) => {
	const id = parseId(params.id);
	if (id === null) return json({ error: { message: 'Invalid receipt ID' } }, { status: 400 });
	try {
		const receipt = await new ReceiptService(locals.db).getReceipt(id);
		return json({ data: receipt });
	} catch (error) {
		if (error instanceof ReceiptError) {
			return json({ error: { message: error.message, code: error.code } }, { status: error.status });
		}
		return json(
			{ error: { message: 'Failed to fetch receipt', details: error instanceof Error ? error.message : String(error) } },
			{ status: 500 }
		);
	}
};

export const DELETE: RequestHandler = async ({ locals, params }) => {
	const id = parseId(params.id);
	if (id === null) return json({ error: { message: 'Invalid receipt ID' } }, { status: 400 });
	try {
		await new ReceiptService(locals.db).deleteReceipt(id);
		return json({ data: { success: true } });
	} catch (error) {
		if (error instanceof ReceiptError) {
			return json({ error: { message: error.message, code: error.code } }, { status: error.status });
		}
		return json(
			{ error: { message: 'Failed to delete receipt', details: error instanceof Error ? error.message : String(error) } },
			{ status: 500 }
		);
	}
};
