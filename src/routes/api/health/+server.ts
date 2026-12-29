import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals }) => {
	try {
		locals.db.get('SELECT 1');

		return json({
			data: {
				status: 'healthy',
				database: 'connected',
				timestamp: new Date().toISOString()
			}
		});
	} catch (error) {
		return json(
			{
				error: {
					message: 'Database connection failed',
					details: error
				}
			},
			{ status: 503 }
		);
	}
};
