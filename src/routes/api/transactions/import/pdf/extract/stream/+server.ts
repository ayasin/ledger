import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { AccountRepository } from '$lib/server/repositories/accounts';
import { StatementExtractionService } from '$lib/server/services/statement-extraction';
import {
	buildStatementPreviewRows,
	mapStatementExtractionError
} from '$lib/server/services/statement-import';
import type { StructuredProgressEvent } from '$lib/server/services/ai';

export const POST: RequestHandler = async ({ locals, request }) => {
	try {
		const formData = await request.formData();
		const accountId = Number(formData.get('accountId'));
		if (!Number.isInteger(accountId) || accountId <= 0) {
			return json({ error: { message: 'Invalid account ID' } }, { status: 400 });
		}
		const file = formData.get('file');
		if (!(file instanceof File)) {
			return json({ error: { message: 'No statement PDF provided' } }, { status: 400 });
		}
		if (file.type && file.type !== 'application/pdf') {
			return json(
				{ error: { message: 'Only PDF bank or credit card statements are supported' } },
				{ status: 400 }
			);
		}

		const account = await new AccountRepository(locals.db).findById(accountId);
		if (!account) {
			return json({ error: { message: 'Account not found' } }, { status: 404 });
		}
		const buffer = Buffer.from(await file.arrayBuffer());
		const encoder = new TextEncoder();

		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				let closed = false;
				const send = (payload: Record<string, unknown>) => {
					if (closed) return;
					try {
						controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
					} catch {
						closed = true;
					}
				};
				const heartbeat = setInterval(() => {
					if (closed) return;
					try {
						controller.enqueue(encoder.encode(': keep-alive\n\n'));
					} catch {
						closed = true;
					}
				}, 10_000);
				const finish = () => {
					if (closed) return;
					closed = true;
					clearInterval(heartbeat);
					try {
						controller.close();
					} catch {
						// Stream already closed by client.
					}
				};

				let pendingKind: StructuredProgressEvent['kind'] | null = null;
				let pendingText = '';
				let pendingToolName: string | undefined;
				let lastFlush = Date.now();
				const flush = () => {
					if (!pendingKind || !pendingText) return;
					send({
						type: 'token',
						kind: pendingKind,
						text: pendingText,
						...(pendingToolName ? { toolName: pendingToolName } : {})
					});
					pendingKind = null;
					pendingText = '';
					pendingToolName = undefined;
					lastFlush = Date.now();
				};
				const onProgress = (event: StructuredProgressEvent) => {
					if (pendingKind && (pendingKind !== event.kind || Date.now() - lastFlush >= 120)) {
						flush();
					}
					if (!pendingKind) pendingKind = event.kind;
					pendingText += event.delta;
					if (event.toolName) pendingToolName = event.toolName;
					if (pendingText.length >= 800) flush();
				};

				void (async () => {
					try {
						const service = new StatementExtractionService(locals.db);
						const extraction = await service.extractFromPdf(
							buffer,
							{ accountName: account.name, accountCurrency: account.currency },
							{
								onStatus: (message) => send({ type: 'status', message }),
								onProgress
							}
						);
						flush();
						send({
							type: 'status',
							message: 'Matching extracted transactions against existing transactions and receipts...'
						});
						const preview = await buildStatementPreviewRows(
							locals.db,
							account,
							extraction.transactions
						);
						send({
							type: 'result',
							data: { model: extraction.model, ...preview }
						});
					} catch (error) {
						flush();
						const mapped = mapStatementExtractionError(error);
						if (mapped.status >= 500) {
							console.error('Failed to stream statement extraction:', error);
						}
						send({ type: 'error', error: mapped.error });
					} finally {
						flush();
						finish();
					}
				})();
			}
		});

		return new Response(stream, {
			headers: {
				'Content-Type': 'text/event-stream; charset=utf-8',
				'Cache-Control': 'no-cache, no-transform',
				Connection: 'keep-alive',
				'X-Accel-Buffering': 'no'
			}
		});
	} catch (error) {
		console.error('Failed to start statement extraction stream:', error);
		return json(
			{
				error: {
					message: 'Failed to start statement extraction',
					details: error instanceof Error ? error.message : String(error)
				}
			},
			{ status: 500 }
		);
	}
};
