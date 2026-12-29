import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { AiConfigError, AiProviderError, AiService } from '$lib/server/services/ai';

export const POST: RequestHandler = async ({ locals }) => {
	try {
		const service = new AiService(locals.db);
		const result = await service.testConnection();
		return json({ data: result });
	} catch (error) {
		if (error instanceof AiConfigError) {
			return json(
				{
					error: {
						message: error.message,
						code: 'AI_NOT_CONFIGURED'
					}
				},
				{ status: 400 }
			);
		}
		if (error instanceof AiProviderError) {
			return json(
				{
					error: {
						message: error.message,
						code: 'AI_PROVIDER_ERROR'
					}
				},
				{ status: 502 }
			);
		}
		console.error('Failed to test AI connection:', error);
		return json(
			{
				error: {
					message: 'Failed to test AI connection',
					details: error instanceof Error ? error.message : String(error)
				}
			},
			{ status: 500 }
		);
	}
};
