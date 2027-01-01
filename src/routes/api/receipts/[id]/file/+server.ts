import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { ReceiptError, ReceiptService } from '$lib/server/services/receipts';

export const GET: RequestHandler = async ({ locals, params }) => {
	const id = parseInt(params.id, 10);
	if (Number.isNaN(id)) return json({ error: { message: 'Invalid receipt ID' } }, { status: 400 });
	try {
		const { receipt, buffer } = await new ReceiptService(locals.db).getReceiptFile(id);
		return new Response(new Uint8Array(buffer), {
			headers: {
				'Content-Type': receipt.mimeType,
				'Content-Disposition': `inline; filename="${receipt.filename.replace(/"/g, '')}"`,
				'Content-Length': String(buffer.length)
			}
		});
	} catch (error) {
		if (error instanceof ReceiptError) {
			return json({ error: { message: error.message, code: error.code } }, { status: error.status });
		}
		return json(
			{ error: { message: 'Failed to read receipt file', details: error instanceof Error ? error.message : String(error) } },
			{ status: 500 }
		);
	}
};
