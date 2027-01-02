import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { EnrichmentService, ReviewError } from '$lib/server/services/enrichment';

export const POST: RequestHandler = async ({ locals }) => {
	try {
		const result = await new EnrichmentService(locals.db).approveAllReviews();
		return json({ data: result });
	} catch (error) {
		if (error instanceof ReviewError) {
			return json({ error: { message: error.message, code: error.code } }, { status: error.status });
		}
		console.error('Failed to approve all reviews:', error);
		return json(
			{
				error: {
					message: 'Failed to approve all reviews',
					details: error instanceof Error ? error.message : String(error)
				}
			},
			{ status: 500 }
		);
	}
};
