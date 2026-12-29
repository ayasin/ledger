import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handle, handleError } from '../src/hooks.server';
import { AuthService } from '../src/lib/server/services/auth';
import { Database } from '../src/lib/server/db';

describe('server hooks', () => {
	let logSpy: ReturnType<typeof vi.spyOn>;
	let errorSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	});

	afterEach(() => {
		logSpy.mockRestore();
		errorSpy.mockRestore();
	});

	function eventFor(pathname: string, authorization?: string) {
		const headers = new Headers();
		if (authorization) headers.set('authorization', authorization);
		return {
			url: new URL(`http://localhost${pathname}`),
			request: new Request(`http://localhost${pathname}`, { headers }),
			locals: {} as any
		};
	}

	it('attaches db and metadata and serves public API routes without auth', async () => {
		const event = eventFor('/api/health');
		const response = await handle({
			event: event as any,
			resolve: async () => new Response('ok')
		});
		expect(event.locals.db).toBeInstanceOf(Database);
		expect(typeof event.locals.requestId).toBe('string');
		expect(typeof event.locals.startTime).toBe('number');
		expect(response.headers.get('X-Request-Id')).toBe(event.locals.requestId);
		expect(response.headers.get('X-Response-Time')).toMatch(/^\d+ms$/);
		expect(logSpy).toHaveBeenCalled();
	});

	it('allows non-API routes without authentication and does not log them', async () => {
		const event = eventFor('/accounts');
		const response = await handle({
			event: event as any,
			resolve: async () => new Response('page')
		});
		expect(response.status).toBe(200);
		expect(logSpy).not.toHaveBeenCalled();
	});

	it('rejects protected API routes without a token or with an invalid token', async () => {
		const missing = eventFor('/api/accounts');
		const missingResponse = await handle({
			event: missing as any,
			resolve: async () => {
				throw new Error('should not resolve');
			}
		});
		expect(missingResponse.status).toBe(401);
		expect(await missingResponse.json()).toEqual({
			error: { message: 'Authentication required' }
		});

		const badToken = eventFor('/api/accounts', 'Bearer not-a-token');
		const badResponse = await handle({
			event: badToken as any,
			resolve: async () => {
				throw new Error('should not resolve');
			}
		});
		expect(badResponse.status).toBe(401);
		expect(await badResponse.json()).toEqual({
			error: { message: 'Invalid or expired token' }
		});

		const wrongScheme = eventFor('/api/accounts', 'Basic abc');
		const wrongResponse = await handle({
			event: wrongScheme as any,
			resolve: async () => new Response('nope')
		});
		expect(wrongResponse.status).toBe(401);
	});

	it('authenticates valid tokens and exposes user info in logs', async () => {
		const token = await new AuthService().generateToken({
			id: 7,
			email: 'user@example.com',
			name: 'Test User'
		});
		const event = eventFor('/api/accounts', `Bearer ${token}`);
		let resolved = false;
		const response = await handle({
			event: event as any,
			resolve: async () => {
				resolved = true;
				return new Response('ok', { status: 201 });
			}
		});
		expect(resolved).toBe(true);
		expect(event.locals.user).toMatchObject({
			userId: 7,
			email: 'user@example.com',
			name: 'Test User'
		});
		expect(response.headers.get('X-Request-Id')).toBeTruthy();
		expect(logSpy.mock.calls[0][0]).toContain('[user:user@example.com]');
		expect(logSpy.mock.calls[0][0]).toContain('201');
	});

	it('colors redirect and error statuses in API logs', async () => {
		const redirect = eventFor('/api/health');
		await handle({
			event: redirect as any,
			resolve: async () => new Response(null, { status: 302 })
		});
		expect(logSpy.mock.calls[0][0]).toContain('302');

		const error = eventFor('/api/health');
		await handle({
			event: error as any,
			resolve: async () => new Response(null, { status: 500 })
		});
		expect(logSpy.mock.calls[1][0]).toContain('500');
	});

	it('logs errors and hides internal error messages for 500s', () => {
		const internal = handleError({
			error: new Error('secret'),
			event: { url: new URL('http://localhost/api/test') } as any,
			status: 500,
			message: 'Internal Error'
		}) as { message?: string; code?: string };
		expect(internal.message).toBe('Internal server error');
		expect(typeof internal.code).toBe('string');
		expect(errorSpy).toHaveBeenCalled();

		const notFound = handleError({
			error: new Error('missing'),
			event: { url: new URL('http://localhost/api/test') } as any,
			status: 404,
			message: 'Not found'
		}) as { message?: string };
		expect(notFound.message).toBe('Not found');
	});
});
