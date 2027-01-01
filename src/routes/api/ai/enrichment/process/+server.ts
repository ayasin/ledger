import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { EnrichmentService, kickEnrichmentWorker } from '$lib/server/services/enrichment';

export const POST: RequestHandler = async ({ locals }) => {
	try {
		kickEnrichmentWorker(locals.db);
		const status = await new EnrichmentService(locals.db).getQueueStatus();
		return json({ data: { started: true, status } });
	} catch (error) {
		console.error('Failed to start enrichment processing:', error);
		return json(
			{ error: { message: 'Failed to start enrichment processing', details: error instanceof Error ? error.message : String(error) } },
			{ status: 500 }
		);
	}
};
