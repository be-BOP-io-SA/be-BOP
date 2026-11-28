import { z } from 'zod';
import {
	API_V1_BATCH_STATUSES,
	API_V1_RESULT_STATUSES,
	API_V1_WARNING_CODES,
	type ApiV1OrdersWriteResponse
} from '$lib/types/ApiV1';
import { ORDER_PAYMENT_STATUSES } from '$lib/types/Order';
import { addLabelSchema, addNoteSchema } from '../schemas/orders-annotate';
import {
	forbidden,
	internalError,
	maintenance,
	notFound,
	rateLimited,
	unauthorized
} from './params';
import type { RouteSheet } from './routeSheet';
import { errorEnvelope } from './shared';
import type { Exactly } from './typeCheck';
import { orderNoteSchema } from './orders';

export const warningSchema = z.object({
	code: z.enum(API_V1_WARNING_CODES),
	message: z.string(),
	productId: z.string().optional(),
	details: z.record(z.unknown()).optional()
});

export const orderResultSchema = z.object({
	externalOrderId: z.string(),
	status: z.enum(API_V1_RESULT_STATUSES),
	orderId: z.string().optional(),
	orderStatus: z
		.enum(ORDER_PAYMENT_STATUSES)
		.optional()
		.describe(
			'Where the order stands once written. `created` only says an order exists. It is ' +
				'`paid` when the payment sent as `paid` covers the amount be-BOP expected, within the ' +
				'one currency unit be-BOP tolerates on any payment. When the amount sent is lower ' +
				'than that, nothing is recorded as paid: the order and its payment stay ' +
				'`pending`, and an `AMOUNT_MISMATCH` warning gives both amounts.'
		),
	warnings: z.array(warningSchema).optional(),
	error: z
		.object({
			code: z.string(),
			message: z.string(),
			details: z.record(z.unknown()).optional()
		})
		.optional()
});

export const ordersWriteResponseSchema = z.object({
	ok: z.boolean(),
	status: z.enum(API_V1_BATCH_STATUSES),
	results: z.array(orderResultSchema)
});

export const ordersWriteResponseIsExact: Exactly<
	z.infer<typeof ordersWriteResponseSchema>,
	ApiV1OrdersWriteResponse
> = true;

export const labelsResponseSchema = z.object({
	ok: z.boolean(),
	orderId: z.string(),
	labels: z.array(z.object({ id: z.string(), name: z.string() })),
	labelCreated: z.boolean()
});
export type LabelsBody = z.infer<typeof labelsResponseSchema>;

export const notesResponseSchema = z.object({
	ok: z.boolean(),
	orderId: z.string(),
	notes: z.array(orderNoteSchema)
});
export type NotesBody = z.infer<typeof notesResponseSchema>;

const writeScope = 'orders:write' as const;

export const postOrdersSheet: RouteSheet = {
	path: '/api/v1/orders',
	method: 'post',
	operationId: 'postOrders',
	tags: ['orders'],
	summary: 'Write orders (batch)',
	scope: writeScope,
	requestBody: {
		schema: { ref: 'OrderWriteRequest' },
		example: {
			orders: [
				{
					externalOrderId: 'pos-ticket-1001',
					currency: 'EUR',
					items: [{ productId: 'espresso', quantity: 1 }],
					payments: [
						{
							method: 'point-of-sale',
							status: 'paid',
							amountMinor: 350,
							currency: 'EUR',
							externalPaymentId: 'pos-pay-1001-a'
						}
					]
				}
			]
		}
	},
	responses: {
		'200': {
			description: 'Batch processed (may include per-command warnings/errors). Not 207.',
			schema: { ref: 'OrdersWriteResponse' }
		},
		'400': { description: 'Validation error', schema: errorEnvelope },
		'401': unauthorized,
		'403': forbidden('Missing required scope (orders:write)'),
		'429': rateLimited,
		'503': maintenance,
		'500': internalError
	}
};

const orderIdParam = {
	in: 'path',
	name: 'orderId',
	required: true,
	schema: { type: 'string' },
	description: 'The `orderId` returned on write and on the order listings.'
} as const;

export const addOrderLabelSheet: RouteSheet = {
	path: '/api/v1/orders/{orderId}/labels',
	method: 'post',
	operationId: 'addOrderLabel',
	tags: ['orders'],
	summary: 'Put an order label on an existing order',
	description:
		'Adds the label to a set: calling twice leaves one label and returns the same body. ' +
		'A label the shop does not have yet is created, looking as `name`, `color` and `icon` ' +
		'say; they are ignored when the label already exists. `color` takes a hexadecimal ' +
		'color or a named CSS color, nothing else: any other value is refused, and one that ' +
		'carries a CSS declaration also flags the API key as suspicious in the admin. ' +
		'A key restricted to its own orders gets 404 for any other order.',
	scope: writeScope,
	parameters: [orderIdParam],
	requestBody: { schema: addLabelSchema, example: { labelId: 'cashless' } },
	responses: {
		'200': {
			description: 'Every label the order now carries',
			schema: labelsResponseSchema,
			example: {
				ok: true,
				orderId: 'ord-1',
				labels: [{ id: 'cashless', name: 'Cashless' }],
				labelCreated: false
			}
		},
		'400': { description: 'Malformed payload', schema: errorEnvelope },
		'401': unauthorized,
		'403': forbidden('Missing required scope (orders:write)'),
		'404': notFound('Order not found, or not written by a key restricted to its own orders'),
		'429': { description: 'Rate limited', schema: errorEnvelope }
	}
};

export const addOrderNoteSheet: RouteSheet = {
	path: '/api/v1/orders/{orderId}/notes',
	method: 'post',
	operationId: 'addOrderNote',
	tags: ['orders'],
	summary: 'Append an employee note to an existing order',
	description:
		'The note joins the ones written from the admin, signed as a system employee named ' +
		'`API - <name of the key>`. Like every employee note, it is read by the shop staff, ' +
		'not by the buyer. Unlike a label, a repeated call appends a second note. A key ' +
		'restricted to its own orders gets 404 for any other order.',
	scope: writeScope,
	parameters: [orderIdParam],
	requestBody: {
		schema: addNoteSchema,
		example: { content: 'Bracelet handed over at the stand' }
	},
	responses: {
		'200': { description: 'Every note the order now carries', schema: notesResponseSchema },
		'400': { description: 'Malformed payload', schema: errorEnvelope },
		'401': unauthorized,
		'403': forbidden('Missing required scope (orders:write)'),
		'404': notFound('Order not found'),
		'429': { description: 'Rate limited', schema: errorEnvelope }
	}
};
