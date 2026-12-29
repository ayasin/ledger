import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { AiSettingsError, AiSettingsService } from '$lib/server/services/ai-settings';
import { updateAiSettingsSchema } from '$lib/server/services/validation';
import { ZodError } from 'zod';

export const GET: RequestHandler = async ({ locals }) => {
	try {
		const service = new AiSettingsService(locals.db);
		return json({ data: await service.getPublicSettings() });
	} catch (error) {
		console.error('Failed to load AI settings:', error);
		return json(
			{
				error: {
					message: 'Failed to load AI settings',
					details: error instanceof Error ? error.message : String(error)
				}
			},
			{ status: 500 }
		);
	}
};

export const PUT: RequestHandler = async ({ locals, request }) => {
	try {
		const body = await request.json();
		const input = updateAiSettingsSchema.parse(body);
		const service = new AiSettingsService(locals.db);
		const settings = await service.updateSettings(input);
		return json({ data: settings });
	} catch (error) {
		if (error instanceof ZodError) {
			return json(
				{
					error: {
						message: 'Validation failed',
						details: error.issues
					}
				},
				{ status: 400 }
			);
		}
		if (error instanceof AiSettingsError) {
			return json(
				{
					error: {
						message: error.message,
						code: 'AI_SETTINGS_INVALID'
					}
				},
				{ status: 400 }
			);
		}
		console.error('Failed to save AI settings:', error);
		return json(
			{
				error: {
					message: 'Failed to save AI settings',
					details: error instanceof Error ? error.message : String(error)
				}
			},
			{ status: 500 }
		);
	}
};
