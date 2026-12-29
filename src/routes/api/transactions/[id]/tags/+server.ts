import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

export const PUT: RequestHandler = async ({ locals, params, request }) => {
	try {
		const transactionId = parseInt(params.id);
		if (isNaN(transactionId)) {
			return json({ error: { message: 'Invalid transaction ID' } }, { status: 400 });
		}

		const { tag_ids } = await request.json();

		if (!Array.isArray(tag_ids)) {
			return json({ error: { message: 'tag_ids must be an array' } }, { status: 400 });
		}

		locals.db.transaction(() => {
			locals.db.run('DELETE FROM transaction_tags WHERE transaction_id = ?', [transactionId]);
			for (const tagId of tag_ids) {
				locals.db.run(
					'INSERT INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)',
					[transactionId, tagId]
				);
			}
		});

		return json({ data: { success: true } });
	} catch (error) {
		console.error('Failed to update transaction tags:', error);
		return json(
			{
				error: {
					message: 'Failed to update transaction tags',
					details: error instanceof Error ? error.message : String(error)
				}
			},
			{ status: 500 }
		);
	}
};
