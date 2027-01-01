import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { EnrichmentService, ReviewError } from '$lib/server/services/enrichment';

export const GET: RequestHandler = async ({ locals }) => {
	try {
		const reviews = await new EnrichmentService(locals.db).listReviews();
		return json({ data: reviews });
	} catch (error) {
		if (error instanceof ReviewError) {
			return json({ error: { message: error.message, code: error.code } }, { status: error.status });
		}
		console.error('Failed to load AI reviews:', error);
		return json(
			{ error: { message: 'Failed to load AI reviews', details: error instanceof Error ? error.message : String(error) } },
			{ status: 500 }
		);
	}
};
