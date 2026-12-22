import { z } from 'zod';
import { CURRENCIES } from '$lib/types/Currency';

export const currencySchema = z.enum(CURRENCIES);

export const amountMinorSchema = z
	.number()
	.int('amountMinor must be an integer (minor units)')
	.nonnegative('amountMinor must be >= 0')
	.describe('Amount in minor units (integer).');

/**
 * A line price may be negative — a deposit given back is a line that takes money off the order.
 * Whether such a line is honoured at all is settled later, by `apiV1.trustExternalPricing`: with
 * the shop pricing its own catalogue, a negative line has nowhere to go and is refused there.
 */
const lineAmountMinorSchema = z
	.number()
	.int('amountMinor must be an integer (minor units)')
	.describe(
		'Amount in minor units (integer). Negative for a line that takes money off the order, such as a deposit given back.'
	);

export const customPriceSchema = z
	.object({
		amountMinor: lineAmountMinorSchema,
		currency: currencySchema
	})
	.strict();

export const orderItemSchema = z
	.object({
		productId: z.string().trim().min(1).max(200),
		quantity: z.number().int().positive().max(1_000_000),
		customPrice: customPriceSchema
			.optional()
			.describe(
				'Price charged for one unit when the shop has ticked "Make the third-party system the ' +
					'prioritary source of truth". Unticked, it is ignored and the catalogue price is charged; ' +
					'either way a price that differs from the catalogue is reported as a PRICE_OVERRIDE warning. ' +
					"Its `currency` must be the order's."
			),
		chosenVariations: z
			.record(z.string(), z.string())
			.optional()
			.describe(
				'The variation chosen in each family, by family name. A link such as `?key=…` sets one ' +
					'(#2688): the identifier of a wristband is a variation value like any other.'
			)
	})
	.strict();

export const paymentSchema = z
	.object({
		method: z.literal('point-of-sale'),
		status: z.enum(['pending', 'paid', 'canceled', 'failed', 'expired']).default('paid'),
		amountMinor: amountMinorSchema,
		currency: currencySchema,
		posLabel: z.string().trim().max(200).optional(),
		/** Stable PoS payment id, kept on the payment row it creates. */
		externalPaymentId: z
			.string()
			.trim()
			.min(1)
			.max(200)
			.optional()
			.describe(
				'Strongly recommended on every payment: stable PoS payment id for safe retries, reordered payments[], and split/add payment matching. Without it, matching falls back to amountMinor+currency+method then unused index (legacy).'
			)
	})
	.strict();

const CUSTOM_FIELDS_MAX_KEYS = 50;
const CUSTOM_FIELD_KEY_MAX_LEN = 100;

const customFieldsSchema = z
	.record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
	.optional()
	.describe(
		`At most ${CUSTOM_FIELDS_MAX_KEYS} entries, each key at most ${CUSTOM_FIELD_KEY_MAX_LEN} characters long.`
	)
	.superRefine((val, ctx) => {
		if (!val) {
			return;
		}
		const entries = Object.entries(val);
		if (entries.length > CUSTOM_FIELDS_MAX_KEYS) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: `customFields must have at most ${CUSTOM_FIELDS_MAX_KEYS} keys`
			});
		}
		for (const [key] of entries) {
			if (key.length > CUSTOM_FIELD_KEY_MAX_LEN) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					message: `customFields key length must be <= ${CUSTOM_FIELD_KEY_MAX_LEN}`,
					path: [key]
				});
			}
		}
	});

/** Reject createdAt outside ±365 days from now (VALIDATION_ERROR at the HTTP layer). */
const CREATED_AT_MAX_SKEW_MS = 365 * 24 * 60 * 60 * 1000;

function refinePaymentCurrency(
	payment: z.infer<typeof paymentSchema>,
	orderCurrency: z.infer<typeof currencySchema>,
	ctx: z.RefinementCtx,
	pathPrefix: (string | number)[]
) {
	if (payment.currency !== orderCurrency) {
		ctx.addIssue({
			code: z.ZodIssueCode.custom,
			message: 'payment.currency must equal order.currency',
			path: [...pathPrefix, 'currency']
		});
	}
}

export const orderCommandSchema = z
	.object({
		externalOrderId: z
			.string()
			.trim()
			.min(1)
			.max(200)
			.describe(
				'Your reference for the order, kept on it as sent. One command, one order: by default a ' +
					'reference this key already sent is refused with the `DUPLICATE_EXTERNAL_ORDER_ID` error ' +
					'(`details.orderId` names the order that holds it, which is left untouched; ' +
					'`details.orderExpired: true` is added when that order has expired). A reference ' +
					'another call is still writing is refused with `EXTERNAL_ORDER_ID_IN_PROGRESS` instead: ' +
					'no order is known for it yet, send the command again. A key set to accept several ' +
					'orders with the same external id creates a new order for each command, except for a ' +
					'command sent again with the same `createdAt`, which is the same sale and is refused as ' +
					'above. That option is only available to a key without a point-of-sale (`pos:*`) right.'
			),
		currency: currencySchema,
		createdAt: z
			.string()
			.datetime({ offset: true })
			.optional()
			.describe('Optional client timestamp (ISO-8601 with offset), within 365 days of now.'),
		items: z.array(orderItemSchema).min(1).max(500),
		/** Singular payment (mono PoS). Prefer `payments` when sending more than one. */
		payment: paymentSchema
			.optional()
			.describe(
				"Singular payment (mono). Either payment or payments is required; payments wins when both are set. Its `currency` must be the order's."
			),
		/** One or more payments. When both `payment` and `payments` are set, `payments` wins. */
		payments: z
			.array(paymentSchema)
			.min(1)
			.max(50)
			.optional()
			.describe(
				"One or more payments, each written as its own payment row, in order, with the status it carries. Their `currency` must be the order's."
			),
		customFields: customFieldsSchema,
		/** Order label ids to put on the order. Unknown ones are dropped with a warning. */
		labels: z
			.array(z.string().trim().min(1).max(200))
			.max(20)
			.optional()
			.describe(
				'Order label ids to put on the order. A label the shop does not have is dropped and ' +
					'reported as a LABEL_MISSING warning — the sale still gets written.'
			),
		notes: z.string().max(5000).optional(),
		/**
		 * `false`: be-BOP notifies nobody about this order, neither the customer nor the shop.
		 * Absent: the shop's usual notifications. Webhooks and event streams are not affected.
		 */
		notifications: z
			.boolean()
			.optional()
			.describe(
				'`false`: be-BOP notifies nobody about this order — neither the customer nor the shop, ' +
					'whatever notifications the shop has turned on. Absent: the shop’s usual notifications. ' +
					'Webhooks and event streams are not notifications and still carry the order. ' +
					'Only followed for an API key that may turn notifications off, a setting of the key. ' +
					'For any other key the order is written, be-BOP notifies as usual, and the result ' +
					'carries a `NOTIFICATIONS_NOT_DISABLED` warning.'
			)
	})
	.strict()
	.superRefine((order, ctx) => {
		const payments = order.payments?.length ? order.payments : order.payment ? [order.payment] : [];
		if (payments.length === 0) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: 'Either payment or payments is required',
				path: ['payment']
			});
		}
		payments.forEach((payment, index) => {
			const pathPrefix = order.payments?.length
				? (['payments', index] as (string | number)[])
				: (['payment'] as (string | number)[]);
			refinePaymentCurrency(payment, order.currency, ctx, pathPrefix);
		});
		order.items.forEach((item, index) => {
			if (item.customPrice && item.customPrice.currency !== order.currency) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					message: 'items[].customPrice.currency must equal order.currency',
					path: ['items', index, 'customPrice', 'currency']
				});
			}
		});
		if (order.createdAt) {
			const t = Date.parse(order.createdAt);
			if (!Number.isNaN(t)) {
				const skew = Math.abs(t - Date.now());
				if (skew > CREATED_AT_MAX_SKEW_MS) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						message: 'createdAt must be within ±365 days of now',
						path: ['createdAt']
					});
				}
			}
		}
	});

/**
 * POST /api/v1/orders request body.
 *
 * One command, one order. An externalOrderId the key already sent is refused, unless the key
 * accepts several orders per external id (see writeOne).
 *
 * currencySnapshot is rejected by .strict() on every object (D4) — no custom superRefine needed.
 */
export const ordersWriteRequestSchema = z
	.object({
		orders: z.array(orderCommandSchema).min(1).max(100)
	})
	.strict();

export type OrdersWriteRequest = z.infer<typeof ordersWriteRequestSchema>;
export type OrderWriteCommand = z.infer<typeof orderCommandSchema>;
export type OrderPaymentWrite = z.infer<typeof paymentSchema>;

/** Normalize singular `payment` or `payments[]` into a payments array (`payments` wins). */
export function normalizeOrderPayments(cmd: OrderWriteCommand): OrderPaymentWrite[] {
	if (cmd.payments?.length) {
		return cmd.payments;
	}
	if (cmd.payment) {
		return [cmd.payment];
	}
	return [];
}
