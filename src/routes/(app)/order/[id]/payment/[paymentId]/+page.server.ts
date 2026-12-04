import { collections, withTransaction } from '$lib/server/database';
import {
	addOrderPayment,
	notifySuperAdminPaymentFailure,
	onOrderPaymentFailed,
	paymentMethodExpiration,
	PaymentGenerationError
} from '$lib/server/orders';
import { logAccountingEvent, employeeFromLocals } from '$lib/server/accounting-log';
import {
	paymentMethods,
	restrictToProducts,
	ALL_PAYMENT_METHODS
} from '$lib/server/payment-methods.js';
import { typedInclude } from '$lib/utils/typedIncludes';
import { error, fail, redirect } from '@sveltejs/kit';
import { z } from 'zod';

export const actions = {
	replaceMethod: async ({ params, request, locals }) => {
		const order = await collections.orders.findOne({
			_id: params.id
		});

		if (!order) {
			throw error(404, 'Order not found');
		}

		if (order.status !== 'pending') {
			throw error(400, 'Order is not pending');
		}

		const payment = order.payments.find((payment) => payment._id.equals(params.paymentId));

		if (!payment) {
			throw error(404, 'Payment not found');
		}

		if (payment.status !== 'pending' && payment.status !== 'failed') {
			throw error(400, `Payment is not ${payment.status}`);
		}

		// Same exclusion as the order page's own loader: `free` settles on creation, so offering it
		// here would let the buyer swap a pending payment for a paid one.
		const methods = restrictToProducts(
			paymentMethods({ hasPosOptions: locals.user?.hasPosOptions }).filter(
				(method) => method !== 'free'
			),
			order.items.map((item) => item.product)
		);

		if (!methods.length) {
			throw error(400, 'No payment methods available');
		}
		const formData = await request.formData();
		const parsed = z
			.object({
				method: z.enum(ALL_PAYMENT_METHODS),
				posSubtype: z.string().nullable().optional()
			})
			.parse({
				method: formData.get('method'),
				posSubtype: formData.get('posSubtype')
			});

		if (!typedInclude(methods, parsed.method)) {
			throw error(400, 'Payment method not available for this order');
		}

		// The order's prices were snapshotted under the old method. A discount granted for paying
		// one way must not be carried over to another, so refuse the swap rather than keep it.
		const appliedDiscountIds =
			order.appliedAutoDiscountIds ??
			(order.appliedAutoDiscountId ? [order.appliedAutoDiscountId] : []);
		if (appliedDiscountIds.length) {
			const appliedDiscounts = await collections.discounts
				.find({ _id: { $in: appliedDiscountIds } })
				.toArray();

			if (
				appliedDiscounts.some(
					(d) => d.paymentMethods?.length && !d.paymentMethods.includes(parsed.method)
				)
			) {
				return fail(400, { discountTiedToPaymentMethod: true });
			}
		}

		try {
			await withTransaction(async (session) => {
				await logAccountingEvent(
					{
						eventType: 'paymentReplace',
						before: {
							method: payment.method,
							paymentId: payment._id.toString(),
							status: payment.status
						},
						after: {
							method: parsed.method,
							price: payment.currencySnapshot.main.price
						},
						objectId: order._id.toString(),
						objectType: 'order',
						...employeeFromLocals(locals)
					},
					session
				);

				await onOrderPaymentFailed(order, payment, 'canceled', {
					preserveOrderStatus: true,
					session
				});

				await addOrderPayment(order, parsed.method, payment.currencySnapshot.main.price, {
					expiresAt: paymentMethodExpiration(parsed.method),
					session,
					...(parsed.method === 'point-of-sale' &&
						parsed.posSubtype && { posSubtype: parsed.posSubtype })
				});
			});
		} catch (err) {
			if (err instanceof PaymentGenerationError) {
				console.error('PaymentGenerationError on replaceMethod:', err.method, err.reason);
				await notifySuperAdminPaymentFailure({
					method: err.method,
					context: 'customer payment retry / method replacement',
					orderId: order._id
				});
				return fail(400, { paymentGenerationFailed: true });
			}
			throw err;
		}
		throw redirect(303, request.headers.get('referer') || `/order/${order._id}`);
	}
};
