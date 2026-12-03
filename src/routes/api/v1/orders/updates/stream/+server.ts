import type { RequestHandler } from '@sveltejs/kit';
import { apiV1Handler, apiV1OptionsHandler } from '$lib/server/api/v1/handler';
import { requireApiKey } from '$lib/server/api/v1/auth';
import { apiError } from '$lib/server/api/v1/errors';
import { streamOrderUpdatesSheet } from '$lib/server/api/v1/sheets/orders';
import { checkRateLimit } from '$lib/server/rateLimit';
import { toOrderAnnotationDto } from '$lib/server/api/v1/orders/listPaid';
import { openPaidOrderStream } from '$lib/server/api/v1/orders/paidStreamConnection';
import { parseApiQuery, textParam } from '$lib/server/api/v1/query';
import { encodeStreamCursor, parseStreamCursor } from '$lib/server/api/v1/orders/paidStream';

export { trailingSlash } from '$lib/server/api/v1/trailing-slash';
export const OPTIONS: RequestHandler = apiV1OptionsHandler;

/**
 * Orders as Server-Sent Events, each time a note or a label is put on one or its personal data is
 * erased. It speaks the same `OrderReadDto` as `GET /api/v1/orders`, plus the date of the last
 * annotation.
 *
 * Those writes leave the sale as it was, so `/api/v1/orders/paid/stream` and
 * `/api/v1/orders/stream` do not announce them: a device that acts on a sale never sees the same
 * sale twice. A system that needs them subscribes here.
 */
export const GET: RequestHandler = apiV1Handler(async (event) => {
	const apiKeyOrError = await requireApiKey(event, streamOrderUpdatesSheet.scope);
	if (apiKeyOrError instanceof Response) {
		return apiKeyOrError;
	}
	const apiKey = apiKeyOrError;

	const limit = checkRateLimit(apiKey._id.toString(), 'api.v1.orders.stream', 30, { minutes: 1 });
	if (limit.limited) {
		return apiError(
			429,
			'RATE_LIMITED',
			'Too many stream connections for this API key',
			undefined,
			{
				'Retry-After': String(limit.retryAfterSeconds)
			}
		);
	}

	// EventSource replays the last id in a header; a fetch-driven client uses the query parameter.
	const query = parseApiQuery(event.url, { last_event_id: textParam });
	if ('error' in query) {
		return query.error;
	}
	const rawLastEventId = event.request.headers.get('last-event-id') ?? query.data.last_event_id;
	const cursorScope = { keyId: apiKey._id.toString(), feed: 'annotations' as const };
	const resumeFrom = parseStreamCursor(rawLastEventId, cursorScope);
	if (rawLastEventId && !resumeFrom) {
		return apiError(
			400,
			'VALIDATION_ERROR',
			'Last-Event-ID is not a cursor issued by this stream',
			{
				field: 'Last-Event-ID'
			}
		);
	}

	return openPaidOrderStream({
		keyId: apiKey._id.toString(),
		maxConcurrentStreams: apiKey.maxConcurrentStreams,
		lifetimeSeconds: apiKey.streamLifetimeSeconds,
		...(apiKey.ownOrdersOnly && { ordersOfKey: apiKey._id }),
		signal: event.request.signal,
		after: resumeFrom,
		feed: cursorScope.feed,
		cursorScope,
		withLabelNames: true,
		render: (order, cursor, labelNames) => {
			const dto = toOrderAnnotationDto(order, labelNames);
			return {
				id: encodeStreamCursor(cursor, cursorScope),
				data: dto,
				fingerprint: dto.orderId
			};
		}
	});
});
