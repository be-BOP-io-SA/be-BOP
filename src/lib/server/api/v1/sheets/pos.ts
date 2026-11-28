import { z } from 'zod';
import { POS_SALE_STATUSES } from '$lib/types/ApiV1Pos';
import type {
	PosCatalogProduct,
	PosCatalogResponse,
	PosCatalogTag,
	PosPaidOrderEvent,
	PosPrice,
	PosSalesResponse
} from '$lib/types/ApiV1Pos';
import { posPriceSchema, posSaleItemSchema, posSalesRequestSchema } from '../pos/schemas';
import { catalogPictureSchema } from './catalog';
import {
	etagResponseHeaders,
	forbidden,
	ifNoneMatchParam,
	internalError,
	malformedParameter,
	notModified,
	pictureParams,
	unauthorized
} from './params';
import type { ResponseSpec, RouteSheet, SchemaSpec } from './routeSheet';
import { errorEnvelope } from './shared';
import type { Exactly } from './typeCheck';
import { warningSchema } from './ordersWrite';

export const posImageDataSchema = catalogPictureSchema.describe(
	'Mirrors be-BOP `ImageData`, and is the same object the general catalog returns — the ' +
		'seam and `/api/v1` disagree about amounts and identifiers, not about where an image ' +
		'lives.'
);

export const posCatalogProductSchema = z
	.object({
		slug: z.string().describe('be-BOP product id. What `PosSaleItem.product` refers back to.'),
		name: z.string(),
		shortDescription: z.string(),
		picture: posImageDataSchema.optional(),
		tagIds: z.array(z.string()),
		vatRate: z
			.number()
			.describe(
				'VAT rate as a percentage, resolved against the shop country — a register sells on ' +
					'the premises, so the buyer country never enters.'
			),
		variationLabels: z
			.object({
				names: z.record(z.string(), z.string()),
				values: z.record(z.string(), z.record(z.string(), z.string()))
			})
			.optional()
			.describe(
				'Display names of the variation families (`names`, by family) and of their values ' +
					'(`values`, by family then value).'
			),
		variations: z
			.record(z.string(), z.array(z.string()))
			.optional()
			.describe(
				'The values the product offers in each variation family, by family name. No price, ' +
					'as for the product itself. Absent when the product has none.'
			)
	})
	.describe(
		'No price: you send `PosSaleItem.price` at sale time, so you already hold your own, and ' +
			'publishing be-BOP’s alongside would be a second source of truth for the same number. ' +
			'`tagIds` is the one addition — tags are how returnables are flagged — and a consumer ' +
			'written against the seam ignores it. `returnable` is not emitted and is not planned: ' +
			'returnables go through the tag widget, and tags are the single source of truth for them.'
	);

export const posCatalogTagSchema = z
	.object({ id: z.string(), name: z.string(), family: z.string().optional() })
	.describe(
		"A tag referenced by the catalog, resolved. Mirrors what be-BOP's own PoS loads for the " +
			'same purpose. `family` is how be-BOP groups tags, and grouping is the point of a ' +
			'tag-driven widget.'
	);

export const posCatalogSchema = z.object({
	products: z.array(posCatalogProductSchema),
	tags: z
		.array(posCatalogTagSchema)
		.describe(
			'Only the tags the returned products carry. Without this dictionary ' +
				'`tagIds` is a list of opaque slugs and a till can label nothing.'
		)
});
export type PosCatalogBody = z.infer<typeof posCatalogSchema>;

export const posPaidOrderEventSchema = z
	.object({
		orderId: z.string(),
		externalOrderId: z
			.string()
			.optional()
			.describe(
				'The reference given when the order was placed through the API. Absent on an order the ' +
					'shop took itself.'
			),
		customFields: z
			.array(z.object({ slug: z.string(), label: z.string(), value: z.string().optional() }))
			.optional()
			.describe('The custom checkout fields collected on the order. Absent when it carries none.'),
		// A response ignores what it does not know: only the request refuses another field.
		amount: posPriceSchema
			.strip()
			.describe(
				'What was received, VAT included — the whole order, or the tagged line alone when ' +
					'the request named a tag.'
			),
		chosenVariations: z
			.record(z.string(), z.string())
			.optional()
			.describe(
				'The variations of the tagged line, present when a tag was named and the line has ' +
					'some. This is how an item scanned at the counter reaches the integration that acts ' +
					'on it: the identifier a `?key=` link set is one of them.'
			),
		vat: z
			.array(z.object({ rate: z.number(), amountMinor: z.number().int() }))
			.optional()
			.describe(
				'The VAT contained in the amount above, one entry per rate. Absent when the order ' +
					'carries none. Snapshotted at payment time, not recomputed: a rate that changed ' +
					'since is not the rate that was charged.'
			)
	})
	.describe(
		'One paid be-BOP order. Consumers deduplicate on `orderId`. ' +
			'No order is flagged as belonging to a particular integration: an integration that acts ' +
			'on some orders and ignores the rest identifies them itself, by the tags their lines ' +
			'carry.'
	);

export const posPaidOrdersPageSchema = z.object({
	orders: z.array(posPaidOrderEventSchema),
	nextCursor: z.string().nullable(),
	lastEventId: z.string().nullable().describe('Null only when the page read no order at all.')
});
export type PosPaidOrdersBody = z.infer<typeof posPaidOrdersPageSchema>;

export const posSalesResponseSchema = z.object({
	results: z
		.array(
			z.object({
				externalOrderId: z.string(),
				status: z
					.enum(POS_SALE_STATUSES)
					.describe(
						'`success`: an order was written for this sale, and it is paid. `pending`: an ' +
							'order was written and it is not paid, because the amount sent does not cover ' +
							'what be-BOP expected or its payment could not be recorded; `orderUrl` points ' +
							'at it. `conflict`: the reference was ' +
							'already received from this key; nothing was written, and `orderUrl` points at ' +
							'the order that holds it.'
					),
				orderId: z
					.string()
					.describe(
						'The order this sale produced, given plainly so that `orderUrl` need not be parsed.'
					),
				orderUrl: z.string().url().describe('URL of the be-BOP order.'),
				orderExpired: z
					.literal(true)
					.optional()
					.describe(
						'Present, and true, only on a `conflict` whose order has expired: no payment is ' +
							'recorded as paid on the order it names. An amount received that fell short, if ' +
							'any, stays noted on its payment.'
					),
				warnings: z
					.array(warningSchema)
					.optional()
					.describe(
						'What writing this sale warned about, as `POST /api/v1/orders` reports it, ' +
							'for instance `NOTIFICATIONS_NOT_DISABLED`. Present only when there is ' +
							'something to report.'
					)
			})
		)
		.describe('One outcome per pushed sale, in the order pushed.')
});
export type PosSalesBody = z.infer<typeof posSalesResponseSchema>;

export const posPriceIsExact: Exactly<z.infer<typeof posPriceSchema>, PosPrice> = true;
export const posCatalogProductIsExact: Exactly<
	z.infer<typeof posCatalogProductSchema>,
	PosCatalogProduct
> = true;
export const posCatalogTagIsExact: Exactly<
	z.infer<typeof posCatalogTagSchema>,
	PosCatalogTag
> = true;
export const posCatalogIsExact: Exactly<
	z.infer<typeof posCatalogSchema>,
	PosCatalogResponse
> = true;
export const posPaidOrderEventIsExact: Exactly<
	z.infer<typeof posPaidOrderEventSchema>,
	PosPaidOrderEvent
> = true;
export const posSalesResponseIsExact: Exactly<
	z.infer<typeof posSalesResponseSchema>,
	PosSalesResponse
> = true;

/** What the document shows as an example, which zod cannot carry. */
const variationsExample = { key: ['3Qz8yTaVbNk7', 'Rf2mWpXs9Lq4'], amount: ['10', '20', '50'] };
export const posPriceSpec: SchemaSpec = {
	zod: posPriceSchema,
	patch: { properties: { amountMinor: { example: 1250 } } }
};
export const posImageDataSpec: SchemaSpec = {
	zod: posImageDataSchema,
	patch: {
		properties: {
			url: { example: 'https://shop.example/api/v1/catalog/products/tartiflette/picture/128' },
			formats: {
				items: {
					properties: {
						url: { example: 'https://shop.example/api/v1/catalog/products/tartiflette/picture/512' }
					}
				}
			}
		}
	}
};
export const posCatalogProductSpec: SchemaSpec = {
	zod: posCatalogProductSchema,
	patch: { properties: { vatRate: { example: 8.1 }, variations: { example: variationsExample } } }
};
export const posPaidOrderEventSpec: SchemaSpec = {
	zod: posPaidOrderEventSchema,
	patch: {
		properties: {
			amount: { properties: { amountMinor: { example: 1250 } } },
			chosenVariations: { example: { key: '3Qz8yTaVbNk7Rf2mWpXs' } },
			vat: { items: { properties: { rate: { example: 8.1 }, amountMinor: { example: 94 } } } }
		}
	}
};
export const posSaleItemSpec: SchemaSpec = {
	zod: posSaleItemSchema,
	patch: {
		properties: {
			price: { properties: { amountMinor: { example: 1250 } } },
			chosenVariations: { example: { key: '3Qz8yTaVbNk7Rf2mWpXs' } }
		}
	}
};
export const posSaleSpec: SchemaSpec = {
	zod: posSalesRequestSchema.element,
	patch: {
		properties: {
			method: { example: 'cashless' },
			soldAt: { example: '2026-07-29T14:03:00Z' }
		}
	}
};

const rateLimitedAfter = (description: string, wait: string): ResponseSpec => ({
	description,
	headers: { 'Retry-After': { description: wait, schema: { type: 'integer', minimum: 1 } } },
	schema: errorEnvelope
});

const tagParam = {
	name: 'tag',
	in: 'query',
	schema: { type: 'string' },
	description:
		'Narrow the feed to orders carrying a line whose product bears this tag, and reduce ' +
		'`amount` to that line — what an integration crediting a single item needs, not the ' +
		'total of a basket it did not sell. The event then also carries `chosenVariations`, ' +
		'the variations of that line, such as the wristband a `?key=` link set. be-BOP holds ' +
		'no domain word: you name ' +
		'the tag. Omitted, every paid order is announced whole. An order carrying more than ' +
		'one line with the tag is not announced at all — there is no correct way to choose ' +
		'between them — and the condition is logged for the shop.'
} as const;

export const getPosCatalogSheet: RouteSheet = {
	path: '/api/v1/pos/products',
	method: 'get',
	operationId: 'getPosCatalog',
	tags: ['pos'],
	summary: 'PoS catalog (whole, ETag-cached)',
	description:
		'The full catalog the till may sell from, unpaginated. Poll it with `If-None-Match`: an ' +
		'unchanged catalog costs a bodyless 304. Ordering is deterministic, which is what makes ' +
		'the validator stable.',
	scope: 'pos:read',
	parameters: [...pictureParams, ifNoneMatchParam],
	responses: {
		'200': {
			description: 'Full catalog, plus the tags its products reference.',
			headers: etagResponseHeaders,
			schema: posCatalogSchema
		},
		'304': notModified,
		'400': malformedParameter,
		'401': unauthorized,
		'403': forbidden(),
		'429': rateLimitedAfter('Rate limited.', 'Seconds to wait before retrying.'),
		'500': internalError
	}
};

export const streamPaidPosOrdersSheet: RouteSheet = {
	path: '/api/v1/pos/orders/stream',
	method: 'get',
	operationId: 'streamPaidPosOrders',
	eventData: posPaidOrderEventSchema,
	tags: ['pos'],
	summary: 'Stream paid PoS orders (SSE)',
	description:
		'Server-sent events for orders that transitioned to paid. The `id:` line carries the ' +
		'resume point be-BOP gives for that event: send it back as `Last-Event-ID` to resume ' +
		'exactly after it. The order id is in the payload and is what consumers deduplicate on — ' +
		'delivery is at-least-once. A `:heartbeat` comment is emitted at least every 30 seconds. ' +
		'No order is flagged as belonging to a particular integration — see `PosPaidOrderEvent`. ' +
		'A sale is announced once: a note, a label or the erasure of personal data added to the ' +
		'order later does not announce it again. The stream carries what happens from the moment ' +
		'it opens and resumes after the last event received; the history, from a date, is read ' +
		'from `GET /api/v1/pos/orders`. The resume hint is advisory: an order id is still ' +
		'accepted and resumes after that order as it is dated now, and an unknown ' +
		'`Last-Event-ID` starts the stream at the live edge rather than failing. ' +
		'Authentication uses the usual Bearer header, so a browser `EventSource` (which cannot ' +
		'set headers) is not a supported client — drive the stream over fetch.',
	scope: 'pos:stream',
	parameters: [
		{
			name: 'Last-Event-ID',
			in: 'header',
			schema: { type: 'string' },
			description:
				'Standard SSE resume header carrying the last `id:` received (or, as before, the ' +
				'last order id seen); advisory. Unknown values are ignored rather than rejected.'
		},
		{
			name: 'last_event_id',
			in: 'query',
			schema: { type: 'string' },
			description: 'Query-parameter form, for clients that cannot set the header.'
		},
		tagParam
	],
	responses: {
		'200': {
			description: 'Event stream of paid orders.',
			contentType: 'text/event-stream',
			schema: { ref: 'PosPaidOrderEvent' },
			example:
				'retry: 5000\n\n:ok\n\nid: 3f2a0c\ndata: {"orderId":"3f2a0c","amount":{"amountMinor":2000,"currency":"CHF"}}\n\n:heartbeat\n\n'
		},
		'400': { description: 'Malformed query parameter', schema: errorEnvelope },
		'401': unauthorized,
		'403': forbidden(),
		'429': rateLimitedAfter(
			'Rate limited, or too many concurrent streams for this API key.',
			'Seconds to wait before reconnecting.'
		),
		'500': internalError
	}
};

export const listPaidPosOrdersSheet: RouteSheet = {
	path: '/api/v1/pos/orders',
	method: 'get',
	operationId: 'listPaidPosOrders',
	tags: ['pos'],
	summary: 'Paid PoS orders (poll)',
	description:
		'The primary transport for the paid-order feed. Same events and same `last_event_id` ' +
		'as the SSE stream on /api/v1/pos/orders/stream, so a client that cannot hold a ' +
		'connection open polls here without relearning anything; `since_ts` reads the history ' +
		'from a date, which the stream does not. ' +
		'`lastEventId` is the resume point after the last order read: feed it back as ' +
		'`last_event_id` to get what follows, even after a long pause. `nextCursor` is that same ' +
		'point while more is waiting, and is null once the page is the tail. Delivery is ' +
		'at-least-once: deduplicate on `orderId`.',
	scope: 'pos:read',
	parameters: [
		{
			name: 'since_ts',
			in: 'query',
			schema: { type: 'integer', format: 'int64', minimum: 0 },
			description: 'Unix epoch seconds; advisory replay hint, inclusive.'
		},
		{
			name: 'last_event_id',
			in: 'query',
			schema: { type: 'string' },
			description:
				'A resume point be-BOP gave — a previous `lastEventId` or `nextCursor`, or an `id:` ' +
				'of the stream. An order id is still accepted and resumes after that order as it is ' +
				'dated now. Unknown values are ignored rather than rejected.'
		},
		tagParam,
		{
			name: 'limit',
			in: 'query',
			schema: { type: 'integer', minimum: 1, maximum: 500, default: 100 }
		},
		ifNoneMatchParam
	],
	responses: {
		'200': {
			description: 'One page of paid orders.',
			headers: etagResponseHeaders,
			schema: posPaidOrdersPageSchema
		},
		'304': notModified,
		'400': { description: 'Malformed since_ts or limit', schema: errorEnvelope },
		'401': unauthorized,
		'403': forbidden(),
		'429': rateLimitedAfter('Rate limited.', 'Seconds to wait before retrying.'),
		'500': internalError
	}
};

export const pushPosSalesSheet: RouteSheet = {
	path: '/api/v1/pos/orders',
	method: 'post',
	operationId: 'pushPosSales',
	tags: ['pos'],
	summary: 'Push PoS sales, batched',
	description:
		'One sale, one order. By default a reference (`externalOrderId`, the seam calls it ' +
		'`saleRef`) this key already sent is a `conflict`: nothing is written, and `orderUrl` ' +
		'points at the order that already holds the reference; the option to accept several ' +
		'orders per external id is not available to a key with a point-of-sale right. A ' +
		'malformed batch ' +
		'is rejected whole and nothing is ingested. A sale that cannot be ingested at all has no ' +
		'order to point at and so no representable outcome here: the request fails rather than ' +
		'inventing a status — 400 when the shop refuses it for good, 500 when a retry may still ' +
		'clear it. Retrying the batch never writes a sale twice — what already landed comes ' +
		'back as a `conflict`.',
	scope: 'pos:write',
	requestBody: { schema: posSalesRequestSchema },
	responses: {
		'200': {
			description: 'Batch processed; one outcome per pushed sale, in the order pushed.',
			schema: { ref: 'PosSalesResponse' }
		},
		'400': {
			description:
				'Either the payload is malformed and nothing was ingested, or the shop refused a ' +
				'sale for a reason a retry will not change — an unsupported currency, an unknown ' +
				'product. `details` then names the refused `externalOrderId`, the domain `code` ' +
				'behind it, and `ingested`: the references of the same batch that did land. Fix ' +
				'the batch and push it whole again; the listed references come back as ' +
				'`conflict`, written once. Do not retry unchanged.',
			schema: errorEnvelope
		},
		'401': unauthorized,
		'403': forbidden(),
		'429': rateLimitedAfter('Rate limited.', 'Seconds to wait before retrying.'),
		'500': {
			description: 'The sale could not be ingested for a reason a retry may clear.',
			schema: errorEnvelope
		}
	}
};
