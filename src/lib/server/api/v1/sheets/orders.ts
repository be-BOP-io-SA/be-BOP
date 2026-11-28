import { z } from 'zod';
import { ORDER_PAYMENT_STATUSES, type OrderAddress } from '$lib/types/Order';
import { amountMinorSchema, currencySchema } from '../schemas/orders-write';
import type { OrderNoteDto } from '../orders/addNote';
import type {
	OrderAnnotationDto,
	OrderReadDto,
	PaidOrderDto,
	PaidOrderItemDto
} from '../orders/listPaid';
import {
	etagResponseHeaders,
	forbidden,
	ifNoneMatchParam,
	internalError,
	lastEventIdRefused,
	malformedParameter,
	notModified,
	orderListingParams,
	rateLimited,
	streamResumeParams,
	unauthorized
} from './params';
import type { RouteSheet, SchemaSpec } from './routeSheet';
import { errorEnvelope } from './shared';
import type { Exactly } from './typeCheck';

export const orderNoteSchema = z.object({
	content: z.string(),
	createdAt: z.string().datetime(),
	author: z.enum(['employee', 'customer', 'system']),
	alias: z.string().optional().describe('Who wrote it, when the note carries an alias.')
});

export const paidOrderItemSchema = z.object({
	productId: z.string(),
	name: z.string(),
	quantity: z.number().int(),
	chosenVariations: z.record(z.string(), z.string()).optional(),
	freeQuantity: z
		.number()
		.int()
		.optional()
		.describe('Units given away on this line (POS offer). Absent when zero.'),
	unitPrice: z
		.object({ amountMinor: amountMinorSchema, currency: currencySchema })
		.describe('Per-unit price after any line discount. Charged units = quantity - freeQuantity.')
});

/** An address is the shop's own shape; the document only says it is an object. */
const addressSchema = z.custom<OrderAddress>();

export const paidOrderSchema = z.object({
	orderId: z.string(),
	number: z.number().int(),
	createdAt: z.string().datetime(),
	paidAt: z.string().datetime().nullable(),
	amountPaid: z
		.object({ amountMinor: amountMinorSchema, currency: currencySchema })
		.describe('What was received, VAT included.'),
	vat: z
		.array(z.object({ rate: z.number(), amountMinor: amountMinorSchema }))
		.optional()
		.describe(
			'The VAT contained in `amountPaid`, one entry per rate, in the same currency. ' +
				'Absent when the order carries none. Snapshotted at payment time, not recomputed: ' +
				'a rate that changed since is not the rate that was charged.'
		),
	externalOrderId: z
		.string()
		.optional()
		.describe(
			'The reference given when the order was placed through the API. Absent on an order the ' +
				'shop took itself.'
		),
	seller: z
		.string()
		.nullable()
		.describe(
			'Who sold it, as the admin order listing shows it. `null` is what that listing ' +
				'labels "System"; an order written through this API carries `externalPartner`.'
		),
	customFields: z
		.array(
			z.object({
				slug: z.string(),
				label: z.string(),
				type: z.string(),
				source: z.enum(['shop', 'api']),
				value: z.string().optional(),
				address: addressSchema.optional(),
				isPersonalData: z.boolean().optional()
			})
		)
		.optional()
		.describe(
			'The custom checkout fields collected on the order, read-only. `source` is `shop` ' +
				'for a field the shop configured and the buyer answered, `api` for one the caller ' +
				'attached to its own write. An address field carries `address` and no `value`.'
		),
	labels: z
		.array(z.object({ id: z.string(), name: z.string() }))
		.optional()
		.describe('The order labels, with the name the shop gave them. Absent when it carries none.'),
	notes: z
		.array(orderNoteSchema)
		.optional()
		.describe('The notes on the order. Absent when it carries none.'),
	items: z.array(paidOrderItemSchema)
});

export const orderSchema = paidOrderSchema.extend({
	status: z.enum(ORDER_PAYMENT_STATUSES).describe('Where the order stands.')
});

export const orderAnnotationSchema = orderSchema.extend({ annotatedAt: z.string().datetime() });

export const paidOrdersPageSchema = z.object({
	ok: z.boolean(),
	orders: z.array(paidOrderSchema),
	page: z.object({ limit: z.number().int(), nextCursor: z.string().nullable() })
});
export type PaidOrdersBody = z.infer<typeof paidOrdersPageSchema>;

export const ordersPageSchema = z.object({
	ok: z.boolean(),
	orders: z.array(orderSchema),
	page: z.object({ limit: z.number().int(), nextCursor: z.string().nullable() })
});
export type OrdersBody = z.infer<typeof ordersPageSchema>;

export const orderNoteIsExact: Exactly<z.infer<typeof orderNoteSchema>, OrderNoteDto> = true;
export const paidOrderItemIsExact: Exactly<
	z.infer<typeof paidOrderItemSchema>,
	PaidOrderItemDto
> = true;
export const paidOrderIsExact: Exactly<z.infer<typeof paidOrderSchema>, PaidOrderDto> = true;
export const orderIsExact: Exactly<z.infer<typeof orderSchema>, OrderReadDto> = true;
export const orderAnnotationIsExact: Exactly<
	z.infer<typeof orderAnnotationSchema>,
	OrderAnnotationDto
> = true;

/** What the document shows as an example, which zod cannot carry. */
const paidOrderExamples = {
	properties: {
		vat: { items: { properties: { rate: { example: 8.1 } } } },
		customFields: {
			items: {
				properties: {
					type: { example: 'free' },
					address: { type: 'object', additionalProperties: true }
				}
			}
		}
	}
};

export const paidOrderSpec: SchemaSpec = { zod: paidOrderSchema, patch: paidOrderExamples };
export const orderNoteSpec: SchemaSpec = orderNoteSchema;
export const paidOrderItemSpec: SchemaSpec = paidOrderItemSchema;
export const orderSpec: SchemaSpec = { zod: orderSchema, patch: paidOrderExamples };

const ordersReadScope = 'orders:read' as const;
const streamScope = 'orders:stream' as const;

const readFailures = {
	'401': unauthorized,
	'403': forbidden(),
	'429': rateLimited,
	'503': { description: 'Maintenance', schema: errorEnvelope },
	'500': internalError
};

export const listOrdersSheet: RouteSheet = {
	path: '/api/v1/orders',
	method: 'get',
	operationId: 'listOrders',
	tags: ['orders'],
	summary: 'List orders, paid or not',
	description:
		'Every order, whatever its payments are worth: a row not paid yet is listed with the ' +
		'`status` it has and an `amountPaid` of zero. Ordered by order number, descending — ' +
		'most recent first. This is the only ordering offered; page through it with `cursor`. ' +
		'Paid orders alone are on `/api/v1/orders/paid`.',
	scope: ordersReadScope,
	parameters: orderListingParams,
	responses: {
		'200': { description: 'The page of orders.', schema: { ref: 'OrdersResponse' } },
		'400': { description: 'A parameter is malformed', schema: errorEnvelope },
		'401': unauthorized,
		'403': forbidden('Missing required scope (orders:read)'),
		'429': rateLimited,
		'503': readFailures['503'],
		'500': internalError
	}
};

export const listPaidOrdersSheet: RouteSheet = {
	path: '/api/v1/orders/paid',
	method: 'get',
	operationId: 'listPaidOrders',
	tags: ['orders'],
	summary: 'List paid orders (poll; see /api/v1/orders/paid/stream for SSE)',
	description:
		'Ordered by order number, descending — most recent first. This is the only ordering ' +
		'offered; page through it with `cursor`.',
	scope: ordersReadScope,
	parameters: [...orderListingParams, ifNoneMatchParam],
	responses: {
		'200': {
			description: 'Paid orders only. Unpaid rows are never returned.',
			headers: etagResponseHeaders,
			schema: { ref: 'PaidOrdersResponse' }
		},
		'304': notModified,
		'400': malformedParameter,
		...readFailures
	}
};

const streamBody = 'text/event-stream';

export const streamPaidOrdersSheet: RouteSheet = {
	path: '/api/v1/orders/paid/stream',
	method: 'get',
	operationId: 'streamPaidOrders',
	tags: ['orders'],
	summary: 'Stream paid orders (SSE)',
	description:
		'Server-Sent Events. Each paid order is one frame: `id: <cursor>` then `data: <PaidOrder>`. ' +
		'A `:heartbeat` comment is sent at least every 30 seconds so a silent connection can be told ' +
		'from a dead one, and a `retry:` hint opens the stream. The `id` is an opaque resume cursor — ' +
		'replay it in `Last-Event-ID` (or the `last_event_id` query parameter) to pick up where the ' +
		'connection dropped. The cursor is signed: only an id this stream sent to the same API key ' +
		'resumes it. Delivery is at-least-once: dedupe on `orderId`. A sale is announced once: a ' +
		'note, a label or the erasure of personal data added to the order later does not announce ' +
		'it again — those are on `/api/v1/orders/updates/stream`. Without `Last-Event-ID` the ' +
		'stream starts at the live edge and replays nothing; the order history is read from ' +
		'`GET /api/v1/orders/paid`. Right after `:ok`, a stream opened at the live edge sends an ' +
		'`id:` line with no event, dated from the moment it opened: keep it, and a connection cut ' +
		'before the first event resumes from there instead of from the present. ' +
		'Authentication uses the same Bearer / X-Api-Key headers as the rest of v1, so a browser ' +
		'`EventSource` (which cannot set headers) is not a supported client — drive the stream over fetch.',
	scope: streamScope,
	parameters: streamResumeParams,
	eventData: paidOrderSchema,
	responses: {
		'200': {
			description: 'Event stream of paid orders.',
			contentType: streamBody,
			schema: z.string(),
			example:
				'retry: 5000\n\n:ok\n\nid: 1735689600000:1f0c8e3a-…\ndata: {"orderId":"1f0c8e3a-…","number":42,"amountPaid":{"amountMinor":1250,"currency":"EUR"},"items":[]}\n\n:heartbeat\n\n'
		},
		'400': lastEventIdRefused,
		'401': unauthorized,
		'403': forbidden(),
		'429': {
			...rateLimited,
			description: 'Rate limited, or too many concurrent streams already open for this API key.',
			headers: {
				'Retry-After': {
					description: 'Seconds to wait before reconnecting.',
					schema: { type: 'integer', minimum: 1 }
				}
			}
		},
		'500': internalError
	}
};

const otherStreamResponses = {
	'400': lastEventIdRefused,
	'401': unauthorized,
	'403': forbidden(),
	'429': {
		description: 'Rate limited, or too many concurrent streams already open for this API key.',
		schema: errorEnvelope
	}
};

export const streamOrdersSheet: RouteSheet = {
	path: '/api/v1/orders/stream',
	method: 'get',
	operationId: 'streamOrders',
	eventData: orderSchema,
	tags: ['orders'],
	summary: 'Stream every order (SSE)',
	description:
		'Server-Sent Events, with the same framing, heartbeat, signed resume cursor and ' +
		'live-edge start as `/api/v1/orders/paid/stream`. Each frame carries the order as ' +
		'`GET /api/v1/orders` returns it. A key restricted to its own orders only receives those. ' +
		'Every order, whatever its payments are worth, on each change of the order itself: created ' +
		'pending, paid, failed, cancelled, expired. A note, a label or the erasure of personal ' +
		'data is not announced here — see `/api/v1/orders/updates/stream`.',
	scope: streamScope,
	parameters: streamResumeParams,
	responses: {
		'200': {
			description: 'Event stream of orders, each frame `id: <cursor>` then `data: <order>`.',
			contentType: streamBody,
			schema: z.string()
		},
		...otherStreamResponses
	}
};

export const streamOrderUpdatesSheet: RouteSheet = {
	path: '/api/v1/orders/updates/stream',
	method: 'get',
	operationId: 'streamOrderUpdates',
	eventData: orderAnnotationSchema,
	tags: ['orders'],
	summary: 'Stream notes, labels and erasures of orders (SSE)',
	description:
		'Server-Sent Events, with the same framing, heartbeat, signed resume cursor and ' +
		'live-edge start as `/api/v1/orders/paid/stream`. Each frame carries the order as ' +
		'`GET /api/v1/orders` returns it, plus `annotatedAt`, the date of its last annotation. The ' +
		'event is the state of the order, not what changed: each note carries its own date, so ' +
		'the new ones are those dated after the last event handled, and the labels are the ones ' +
		'now on the order, to compare with the caller’s own. A key restricted to its own orders ' +
		'only receives those. ' +
		'Every order, each time a note or a label is put on it or its personal data is erased — ' +
		'and only then. Those writes leave the sale as it was, which is why the other order ' +
		'streams do not announce them.',
	scope: streamScope,
	parameters: streamResumeParams,
	responses: {
		'200': {
			description: 'Event stream of orders, each frame `id: <cursor>` then `data: <order>`.',
			contentType: streamBody,
			schema: z.string()
		},
		...otherStreamResponses
	}
};
