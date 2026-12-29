import type { RequestEvent } from '@sveltejs/kit';

export interface HandlerCallOptions {
	handler: (event: any) => Promise<Response> | Response;
	db: unknown;
	params?: Record<string, string>;
	url?: string;
	method?: string;
	body?: unknown;
	headers?: Record<string, string>;
	request?: Request;
	locals?: Record<string, unknown>;
}

export async function callHandler({
	handler,
	db,
	params = {},
	url = 'http://localhost/api/test',
	method = 'GET',
	body,
	headers = {},
	request,
	locals = {}
}: HandlerCallOptions): Promise<Response> {
	const finalHeaders = new Headers(headers);
	let finalRequest = request;

	if (!finalRequest) {
		let requestBody: BodyInit | undefined;
		if (body instanceof FormData) {
			requestBody = body;
		} else if (body !== undefined) {
			requestBody = JSON.stringify(body);
			if (!finalHeaders.has('content-type')) {
				finalHeaders.set('content-type', 'application/json');
			}
		}
		finalRequest = new Request(url, {
			method,
			headers: finalHeaders,
			body: requestBody
		});
	}

	const event = {
		locals: { db, ...locals },
		params,
		url: new URL(url),
		request: finalRequest,
		cookies: { get: () => undefined, set: () => {}, delete: () => {} },
		fetch,
		getClientAddress: () => '127.0.0.1',
		platform: undefined,
		route: { id: '/api/test' },
		isDataRequest: false,
		isSubRequest: false,
		isRemoteRequest: false,
		tracing: { enabled: false, start: () => ({ end: () => {} }) }
	} as unknown as RequestEvent;

	return handler(event);
}

export async function readJson<T = any>(response: Response): Promise<T> {
	return (await response.json()) as T;
}
