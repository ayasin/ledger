import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { EnrichmentService, ReviewError } from '$lib/server/services/enrichment';

export const POST: RequestHandler = async ({ locals, params }) => {
	const id = parseInt(params.id, 10);
	if (Number.isNaN(id)) return json({ error: { message: 'Invalid review ID' } }, { status: 400 });
	try {
		const result = await new EnrichmentService(locals.db).approveReview(id);
		return json({ data: result });
	} catch (error) {
		if (error instanceof ReviewError) {
			return json({ error: { message: error.message, code: error.code } }, { status: error.status });
		}
		console.error('Failed to approve review:', error);
		return json(
			{
				error: {
					message: 'Failed to approve review',
					details: error instanceof Error ? error.message : String(error)
				}
			},
			{ status: 500 }
		);
	}
};
