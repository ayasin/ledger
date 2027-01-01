import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { ReceiptError, ReceiptService } from '$lib/server/services/receipts';
import type { ReceiptStatus } from '$lib/server/db/schema';

export const GET: RequestHandler = async ({ locals, url }) => {
	try {
		const status = url.searchParams.get('status') as ReceiptStatus | null;
		const service = new ReceiptService(locals.db);
		const receipts = await service.listReceipts(status || undefined);
		return json({ data: receipts });
	} catch (error) {
		console.error('Failed to list receipts:', error);
		return json(
			{ error: { message: 'Failed to list receipts', details: error instanceof Error ? error.message : String(error) } },
			{ status: 500 }
		);
	}
};

export const POST: RequestHandler = async ({ locals, request }) => {
	try {
		const formData = await request.formData();
		const file = formData.get('file');
		if (!(file instanceof File)) {
			return json({ error: { message: 'No receipt image provided' } }, { status: 400 });
		}
		const service = new ReceiptService(locals.db);
		const receipt = await service.createReceipt({
			filename: file.name,
			mimeType: file.type,
			buffer: Buffer.from(await file.arrayBuffer())
		});
		return json({ data: receipt }, { status: 201 });
	} catch (error) {
		if (error instanceof ReceiptError) {
			return json({ error: { message: error.message, code: error.code } }, { status: error.status });
		}
		console.error('Failed to upload receipt:', error);
		return json(
			{ error: { message: 'Failed to upload receipt', details: error instanceof Error ? error.message : String(error) } },
			{ status: 500 }
		);
	}
};
