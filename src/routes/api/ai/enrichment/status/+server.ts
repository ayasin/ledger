import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { EnrichmentService } from '$lib/server/services/enrichment';

export const GET: RequestHandler = async ({ locals }) => {
	try {
		const status = await new EnrichmentService(locals.db).getQueueStatus();
		return json({ data: status });
	} catch (error) {
		console.error('Failed to load enrichment status:', error);
		return json(
			{ error: { message: 'Failed to load enrichment status', details: error instanceof Error ? error.message : String(error) } },
			{ status: 500 }
		);
	}
};
