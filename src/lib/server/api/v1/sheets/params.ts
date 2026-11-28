import { ORDER_PAYMENT_STATUSES } from '$lib/types/Order';
import type { ParameterSpec, ResponseSpec } from './routeSheet';
import { errorEnvelope } from './shared';

/** `picture` and `sizes`: how a picture travels and which sizes come, on every read that carries one. */
export const pictureParams: ParameterSpec[] = [
	{
		name: 'picture',
		in: 'query',
		schema: { type: 'string', enum: ['url', 'data-uri', 'none'], default: 'url' },
		description:
			'`url` links each size into be-BOP (default). `data-uri` inlines the bytes, so one call ' +
			'carries the images and no follow-up request is needed — pair it with a single `sizes` ' +
			'bucket. `none` omits the picture entirely.'
	},
	{
		name: 'sizes',
		in: 'query',
		schema: { type: 'string', pattern: '^(all|[1-9][0-9]*)$', default: 'all' },
		description:
			'`all` returns every generated size (default). A bucket — xs/s/m/l/xl, i.e. ' +
			'128/256/512/1024/2048 px — returns just that one. A source too small for the bucket ' +
			'resolves to the largest size at or below it, and to the smallest when even that is ' +
			'too large, so a picture is never missing because of the bucket asked for.'
	}
];

export const ifNoneMatchParam: ParameterSpec = {
	name: 'If-None-Match',
	in: 'header',
	required: false,
	schema: { type: 'string' },
	description:
		'Strong entity-tag returned by a previous read. When it still matches, the server answers 304 with no body.'
};

/** What a read that can be answered with 304 sends back with its body. */
export const etagResponseHeaders = {
	ETag: {
		description: 'Strong validator (opaque SHA-256 of the JSON body). Replay it in If-None-Match.',
		schema: { type: 'string' }
	},
	'Cache-Control': {
		description: 'Always `private, no-cache` — per-API-key payloads must be revalidated.',
		schema: { type: 'string' }
	}
};

export const notModified: ResponseSpec = {
	description: 'Not modified — the If-None-Match validator still matches. Body is empty.',
	headers: etagResponseHeaders
};

/** A read refuses a query parameter it cannot read, rather than dropping it. */
export const malformedParameter: ResponseSpec = {
	description: 'A parameter is malformed',
	schema: errorEnvelope
};

export const unauthorized: ResponseSpec = {
	description: 'Missing or invalid API key',
	schema: errorEnvelope
};

export const forbidden = (description = 'Missing required scope'): ResponseSpec => ({
	description,
	schema: errorEnvelope
});

export const notFound = (description: string): ResponseSpec => ({
	description,
	schema: errorEnvelope
});

export const rateLimited: ResponseSpec = {
	description:
		'Rate limited. Retry-After header = remaining seconds until the rate-limit window resets (ceil, minimum 1).',
	headers: {
		'Retry-After': {
			description: 'Seconds to wait before retrying (remaining window).',
			schema: { type: 'integer', minimum: 1 }
		}
	},
	schema: errorEnvelope
};

export const maintenance: ResponseSpec = { description: 'Maintenance', schema: errorEnvelope };

export const internalError: ResponseSpec = { description: 'Internal error', schema: errorEnvelope };

/**
 * Order filters. Each is backed by an existing index on `orders`; a malformed value is rejected
 * with 400 rather than dropped, so a filter never silently widens the result set.
 */
export const orderFilterParams: ParameterSpec[] = [
	{
		name: 'productId',
		in: 'query',
		schema: { type: 'string' },
		description: 'Orders containing this product id on at least one line.'
	},
	{
		name: 'status',
		in: 'query',
		schema: { type: 'string', enum: [...ORDER_PAYMENT_STATUSES] },
		description: 'Order-level status.'
	},
	{
		name: 'number',
		in: 'query',
		schema: { type: 'integer', minimum: 1 },
		description: 'Exact order number.'
	},
	{
		name: 'label',
		in: 'query',
		schema: { type: 'string' },
		description: 'Orders carrying this order label id.'
	},
	{
		name: 'seller',
		in: 'query',
		schema: { type: 'string' },
		description:
			'Orders sold by this seller alias — `externalPartner` for the ones this API wrote. ' +
			'`null` selects the orders the admin listing labels "System".'
	},
	{
		name: 'externalOrderId',
		in: 'query',
		schema: { type: 'string' },
		description:
			'Your own order reference. Always scoped to the calling API key — a reference issued by another key is never returned.'
	}
];

export const orderCursorParam: ParameterSpec = {
	name: 'cursor',
	in: 'query',
	schema: { type: 'integer', minimum: 1 },
	description:
		'Pagination cursor. Replay `page.nextCursor` from the previous response — it is the order ' +
		'number of the last row read, and the next page continues strictly below it.'
};

/** The page of an order listing: its size, and where the next one starts. */
export const orderListingParams: ParameterSpec[] = [
	{ name: 'since', in: 'query', schema: { type: 'string', format: 'date-time' } },
	{ name: 'until', in: 'query', schema: { type: 'string', format: 'date-time' } },
	{
		name: 'limit',
		in: 'query',
		schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 }
	},
	orderCursorParam,
	...orderFilterParams
];

/** How a stream is resumed: by header, or by query parameter for a client that cannot set one. */
export const streamResumeParams: ParameterSpec[] = [
	{
		name: 'Last-Event-ID',
		in: 'header',
		schema: { type: 'string' },
		description:
			'Resume cursor from the last `id:` received. Rejected with 400 when it was not issued by this stream to this API key.'
	},
	{
		name: 'last_event_id',
		in: 'query',
		schema: { type: 'string' },
		description: 'Query-parameter form of Last-Event-ID, for clients that cannot set the header.'
	}
];

export const lastEventIdRefused: ResponseSpec = {
	description: 'Last-Event-ID not issued by this stream to this API key',
	schema: errorEnvelope
};
