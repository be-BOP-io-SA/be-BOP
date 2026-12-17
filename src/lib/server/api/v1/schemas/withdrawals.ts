import { z } from 'zod';
import { CURRENCIES } from '$lib/types/Currency';

/** What a till sends to offer a withdraw the shop pays. */
export const withdrawRequestSchema = z
	.object({
		/** Lower bound the wallet may choose. Defaults to the maximum: a fixed-amount withdraw. */
		minSat: z.number().int().positive().max(100_000_000).optional(),
		maxSat: z.number().int().positive().max(100_000_000).optional(),
		/**
		 * The same offer named in the shop's own currency: a till knows it owes 4,00 CHF, not how
		 * many sats that is this afternoon. Converted at the shop's current rate, once, when the
		 * withdraw is created — the code that comes out is denominated in sats like any other.
		 */
		amount: z.number().positive().max(1_000_000_000).optional(),
		minAmount: z.number().positive().max(1_000_000_000).optional(),
		currency: z.enum(CURRENCIES).optional(),
		description: z.string().trim().min(1).max(200).optional(),
		/** The order this withdraw settles. Optional — a withdraw can stand on its own. */
		orderId: z.string().trim().min(1).max(200).optional(),
		expiresInSeconds: z
			.number()
			.int()
			.min(60)
			.max(7 * 24 * 3600)
			.optional(),
		/**
		 * Return the code in the response body rather than as a link. A till that prints a ticket
		 * has nowhere to fetch an image from, so it gets the SVG inline.
		 */
		includeQrCode: z.boolean().optional()
	})
	.strict()
	.superRefine((body, ctx) => {
		const issue = (message: string, path: string) =>
			ctx.addIssue({ code: z.ZodIssueCode.custom, message, path: [path] });

		// One way of naming the amount, never two: a payload carrying both would leave the shop to
		// guess which one the till meant.
		if ((body.maxSat === undefined) === (body.amount === undefined)) {
			issue('Provide either maxSat, or amount with currency', 'maxSat');
		}
		if (body.amount !== undefined && body.currency === undefined) {
			issue('currency is required when the amount is not in sats', 'currency');
		}
		if (body.currency !== undefined && body.amount === undefined) {
			issue('currency only applies to amount', 'currency');
		}
		if (body.minSat !== undefined) {
			if (body.maxSat === undefined) {
				issue('minSat only applies to maxSat', 'minSat');
			} else if (body.minSat > body.maxSat) {
				issue('minSat must not exceed maxSat', 'minSat');
			}
		}
		if (body.minAmount !== undefined) {
			if (body.amount === undefined) {
				issue('minAmount only applies to amount', 'minAmount');
			} else if (body.minAmount > body.amount) {
				issue('minAmount must not exceed amount', 'minAmount');
			}
		}
	});
