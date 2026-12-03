import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { POS_ACTIONS } from '$lib/types/PosAction';
import { CURRENCIES } from '$lib/types/Currency';

/**
 * A price on the wire, as on `/api/v1/orders`: an integer amount in minor units (`1250` in CHF is
 * 12.50 CHF), so no amount is ever rounded on its way in.
 *
 * Every be-BOP currency is accepted; an integration contract that pins a single one is a subset.
 */
export const posPriceSchema = z
	.object({
		amountMinor: z
			.number()
			.int('amountMinor must be an integer (minor units)')
			.positive('amountMinor must be > 0'),
		currency: z.enum(CURRENCIES)
	})
	.strict()
	.describe(
		'A price on the wire, as on `/api/v1/orders`: an integer amount in minor units ' +
			'(`1250` in CHF is 12.50 CHF).'
	);

export const posSaleItemSchema = z
	.object({
		/** Catalog product slug — a be-BOP product `_id`. */
		product: z
			.string()
			.trim()
			.min(1)
			.max(200)
			.describe('Catalog product slug (see `PosCatalogProduct.slug`).'),
		quantity: z.number().int().positive().max(1_000_000),
		price: posPriceSchema.describe('Unit price at sale time.'),
		chosenVariations: z
			.record(z.string(), z.string())
			.optional()
			.describe(
				'The variation chosen in each family, by family name, as `PosCatalogProduct.variations` ' +
					'lists them.'
			)
	})
	.strict();

/**
 * How far ahead a `soldAt` may sit before it is refused. The past is unbounded.
 *
 * Wide enough to absorb any timezone misconfiguration — a till sending local time as if it were
 * UTC is off by at most 14 hours, the largest offset in use — and any daylight-saving shift. It is
 * deliberately wider than clock drift, which is minutes.
 *
 * The cost of that width: 24 hours is enough to cross one day boundary, so a genuinely wrong date
 * can still land in the wrong Z-ticket. Tightening this is a one-line change.
 */
const SOLD_AT_MAX_FUTURE_MS = 24 * 60 * 60 * 1000;

export const posSaleSchema = z
	.object({
		/** Minted by the caller. Never be-BOP's order `_id`. */
		externalOrderId: z
			.string()
			.trim()
			.min(1)
			.max(200)
			.describe(
				"Minted by the caller. Correlation handle, one per sale — never be-BOP's order id. " +
					"Named `saleRef` in the seam document; be-BOP's name is used here."
			),
		items: z
			.array(posSaleItemSchema)
			.min(1)
			.max(500)
			.describe('The currency of the price of each line must be the one of `totalPrice`.'),
		totalPrice: posPriceSchema,
		/**
		 * Slug of the PoS payment subtype the shop configured, resolved against
		 * `posPaymentSubtypes`. be-BOP splits payment into an axis — always `point-of-sale` for a
		 * till — and this subtype; an integration names its own.
		 */
		method: z
			.string()
			.trim()
			.min(1)
			.max(200)
			.describe(
				'Slug of the PoS payment subtype the shop configured. be-BOP models payment on two ' +
					'levels: an axis (always `point-of-sale` here) and this subtype, resolved against ' +
					"the shop's configured subtypes. A slug the shop has not configured raises a " +
					'POS_LABEL_UNKNOWN warning on each sale rather than a silent mislabel.'
			),
		/**
		 * When the sale happened at the till, not when it was ingested. RFC 3339 with offset, so the
		 * instant is unambiguous whatever the till's timezone.
		 *
		 * Bounded on the future only. Reporting and VAT day boundaries follow this value, and #2695
		 * makes it worse than a reporting error: the Z-ticket carries perpetual per-rate totals in a
		 * signed, append-only chain, so a sale filed under the wrong day cannot be corrected, only
		 * appended to. A sale in the future is always a bug; a sale in the past is a late batch,
		 * which is exactly what a till that lost its link is expected to produce.
		 */
		soldAt: z
			.string()
			.datetime({ offset: true })
			.describe(
				'When the sale happened at the till, RFC 3339 with offset. Distinct from the ' +
					'ingestion time, which in a deferred batch may land much later; reporting and VAT ' +
					'day boundaries follow this. Bounded on the future only, at 24 hours: a sale ahead ' +
					'of now is a bug, while a sale in the past is a late batch and is accepted however ' +
					'old. The window is wide enough to absorb any timezone misconfiguration (at most ' +
					'14 hours) or daylight-saving shift.'
			),
		notifications: z
			.boolean()
			.optional()
			.describe(
				'`false`: be-BOP notifies nobody about this sale, neither the customer nor the ' +
					'shop. Absent: the shop’s usual notifications. Only followed for an API key ' +
					'that may turn notifications off; for any other key be-BOP notifies as usual.'
			)
	})
	.strict()
	.superRefine((sale, ctx) => {
		const soldAt = Date.parse(sale.soldAt);
		if (!Number.isNaN(soldAt) && soldAt - Date.now() > SOLD_AT_MAX_FUTURE_MS) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: 'soldAt must not be more than 24 hours in the future',
				path: ['soldAt']
			});
		}
		sale.items.forEach((item, index) => {
			if (item.price.currency !== sale.totalPrice.currency) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					message: 'items[].price.currency must equal totalPrice.currency',
					path: ['items', index, 'price', 'currency']
				});
			}
		});
	});

/** `POST /api/v1/pos/orders` body: a bare array of sales. */
export const posSalesRequestSchema = z.array(posSaleSchema).min(1).max(100);

export type PosSale = z.infer<typeof posSaleSchema>;
export type PosSaleItem = z.infer<typeof posSaleItemSchema>;

const operatorIdSchema = z
	.string()
	.refine((id) => ObjectId.isValid(id), 'operatorId must be the id of an operator')
	.describe('The operator, as listed by /pos/operators.');

/**
 * Whether an operator may take an action on a terminal: the operator is named, and proves it with
 * their PIN or their badge.
 */
export const posAuthorizeRequestSchema = z.union([
	z.object({
		action: z.enum(POS_ACTIONS),
		operatorId: operatorIdSchema,
		badge: z.string().min(1).max(100).describe('The identifier read on the badge.')
	}),
	z.object({
		action: z.enum(POS_ACTIONS),
		operatorId: operatorIdSchema,
		pin: z.string().max(8).describe('The PIN of the operator.')
	})
]);
