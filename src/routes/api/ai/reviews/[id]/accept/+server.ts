import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { EnrichmentService, ReviewError } from '$lib/server/services/enrichment';
import { z, ZodError } from 'zod';

const bodySchema = z.object({
	keys: z.array(z.string().min(1)).optional(),
	apply_all: z.boolean().optional()
});

export const POST: RequestHandler = async ({ locals, params, request }) => {
	const id = parseInt(params.id, 10);
	if (Number.isNaN(id)) return json({ error: { message: 'Invalid review ID' } }, { status: 400 });
	try {
		const body = bodySchema.parse(await request.json());
		const review = await new EnrichmentService(locals.db).acceptSuggestions(
			id,
			body.keys ?? [],
			body.apply_all ?? false
		);
		return json({ data: review });
	} catch (error) {
		if (error instanceof ZodError) {
			return json({ error: { message: 'Validation failed', details: error.issues } }, { status: 400 });
		}
		if (error instanceof ReviewError) {
			return json({ error: { message: error.message, code: error.code } }, { status: error.status });
		}
		console.error('Failed to accept AI suggestions:', error);
		return json(
			{ error: { message: 'Failed to accept AI suggestions', details: error instanceof Error ? error.message : String(error) } },
			{ status: 500 }
		);
	}
};
