import type { Order } from '$lib/types/Order';
import {
	ObjectId,
	type ChangeStreamDocument,
	Timestamp,
	ChangeStream,
	type ClientSession
} from 'mongodb';
import { z } from 'zod';
import { collections, withTransaction } from '../database';
import { Lock } from '../lock';
import { ORIGIN } from '$lib/server/env-config';
import { Kind } from 'nostr-tools';
import { toBitcoins } from '$lib/utils/toBitcoins';
import { getUnixTime, subHours } from 'date-fns';
import { refreshPromise, type EmailTemplateKey, runtimeConfig } from '../runtime-config';
import { refreshAvailableStockInDb } from '../product';
import { rateLimit } from '../rateLimit';
import { isOrderFullyPaid } from '../orders';
import { FRACTION_DIGITS_PER_CURRENCY } from '$lib/types/Currency';
import { queueEmail } from '../email';
import { useI18n } from '$lib/i18n';
import { isChangeStreamPositionLost } from '../utils/isChangeStreamPositionLost';
import type { PaymentMethod } from '../payment-methods';

/**
 * Email announcing a payment still waiting to be settled. `null` for the methods with
 * nothing for the buyer to pay online. Typed as a full Record so a new payment method
 * cannot compile until someone decides what it sends.
 */
const PENDING_PAYMENT_TEMPLATE = {
	bitcoin: 'order.payment.pending.bitcoin',
	zcash: 'order.payment.pending.zcash',
	lightning: 'order.payment.pending.lightning',
	card: 'order.payment.pending.card',
	'bank-transfer': 'order.payment.pending.bank-transfer',
	paypal: 'order.payment.pending.paypal',
	taler: 'order.payment.pending.taler',
	osb: 'order.payment.pending.osb',
	custom: 'order.payment.pending.custom',
	'point-of-sale': null,
	free: null
} satisfies Record<PaymentMethod, EmailTemplateKey | null>;

const lock = new Lock('order-notifications');

const processingIds = new Set<string>();

const watchQuery = [
	{
		$match: {
			$or: [
				{
					operationType: 'insert'
				},
				{
					operationType: 'update'
				}
			]
		}
	}
];

let changeStream: ChangeStream<Order> | null = null;

async function watch(opts?: { operationTime?: Timestamp }) {
	try {
		rateLimit('0.0.0.0', 'changeStream.order-notifications', 10, { minutes: 5 });
	} catch (err) {
		console.error('Too many changestream restarts for order-notifications, aborting');
		process.exit(1);
	}
	changeStream = collections.orders
		.watch(watchQuery, {
			fullDocument: 'updateLookup',
			...(opts?.operationTime
				? {
						startAtOperationTime: opts.operationTime
				  }
				: {
						startAfter:
							(await collections.runtimeConfig
								.findOne({ _id: 'orderNotificationsResumeToken' })
								.then((val) => val?.data)) || undefined
				  })
		})
		.on('change', (ev) => handleChanges(ev).catch(console.error))
		.once('error', async (err) => {
			console.error('change stream error', err);
			// In case it couldn't resume correctly, start from 1 hour ago
			changeStream?.close().catch(console.error);
			changeStream = null;

			if (isChangeStreamPositionLost(err)) {
				watch({ operationTime: Timestamp.fromBits(0, getUnixTime(subHours(new Date(), 1))) });
			} else {
				watch();
			}
		});

	return changeStream;
}

lock.onAcquire = () => {
	watch().catch(console.error);
};

async function handleChanges(change: ChangeStreamDocument<Order>): Promise<void> {
	if (!lock.ownsLock) {
		changeStream?.close().catch(console.error);
		changeStream = null;
		return;
	}
	if (!('fullDocument' in change) || !change.fullDocument) {
		return;
	}

	if (change.operationType === 'update') {
		const updatedFields = Object.keys(change.updateDescription.updatedFields ?? {});
		if (!updatedFields.some((field) => field === 'payments' || field.startsWith('payments.'))) {
			return;
		}
	}

	await handleOrderNotification(change.fullDocument);
	await collections.runtimeConfig.updateOne(
		{ _id: 'orderNotificationsResumeToken' },
		{ $set: { data: change._id, updatedAt: new Date() } },
		{ upsert: true }
	);
}

async function handleOrderNotification(order: Order): Promise<void> {
	await refreshPromise;

	if (processingIds.has(order._id.toString())) {
		return;
	}

	let payments = order.payments.filter((p) => p.status !== p.lastStatusNotified);

	if (payments.length === 0) {
		return;
	}

	try {
		processingIds.add(order._id.toString());

		const updatedOrder = await collections.orders.findOne({
			_id: order._id
		});
		if (!updatedOrder) {
			return;
		}
		order = updatedOrder;

		payments = order.payments.filter((p) => p.status !== p.lastStatusNotified);
		if (payments.length === 0) {
			return;
		}

		const { npub, email } = order.notifications.paymentStatus;
		// Written with notifications off: neither the customer nor the shop hears about it. Its
		// payments are still marked as handled, and the stock still refreshed.
		const silent = !!order.skipNotifications;
		for (const payment of payments) {
			await withTransaction(async (session) => {
				if (npub && !silent) {
					let content = `Payment for order #${order.number} is ${payment.status}, see ${ORIGIN}/order/${order._id}`;

					if (payment.status === 'pending') {
						if (payment.method === 'bitcoin') {
							content += `\n\nPlease send ${toBitcoins(
								payment.price.amount,
								payment.price.currency
							).toLocaleString('en-US', { maximumFractionDigits: 8 })} BTC to ${payment.address}`;
						} else if (payment.method === 'zcash') {
							// A zcash payment is priced in ZEC, its settlement currency.
							content += `\n\nPlease send ${payment.price.amount.toLocaleString('en-US', {
								maximumFractionDigits: 8
							})} ZEC to ${payment.address}`;
						} else if (payment.method === 'lightning') {
							content += `\n\nPlease pay this invoice: ${payment.address}`;
						} else if (payment.method === 'card') {
							content += `\n\nPlease pay using this link: ${payment.address}`;
						}
					}
					if (payment.status === 'paid' && !isOrderFullyPaid(order)) {
						content += `Order #${order.number} is not fully paid yet`;
					}
					await collections.nostrNotifications.insertOne(
						{
							_id: new ObjectId(),
							createdAt: new Date(),
							kind: Kind.EncryptedDirectMessage,
							updatedAt: new Date(),
							content,
							dest: npub
						},
						{
							session
						}
					);
				}
				// #region emailNotification
				let templateKey: EmailTemplateKey | null = null;
				switch (payment.status) {
					case 'canceled':
						templateKey = 'order.payment.canceled';
						break;
					case 'expired':
						templateKey = 'order.payment.expired';
						break;
					case 'paid':
						if (isOrderFullyPaid(order)) {
							templateKey = 'order.paid';
						} else {
							templateKey = 'order.payment.paid';
						}
						break;
					case 'pending':
						templateKey = PENDING_PAYMENT_TEMPLATE[payment.method];
						break;
					case 'failed':
						break;
					default:
						payment.status satisfies never;
						break;
				}

				const { t } = useI18n(order.locale || 'en');

				if (templateKey && !silent) {
					const vars = {
						orderNumber: order.number.toLocaleString(order.locale || 'en'),
						orderLink: `${ORIGIN}/order/${order._id}`,
						paymentLink: `${ORIGIN}/order/${order._id}/payment/${payment._id}/pay`,
						invoiceLink: `${ORIGIN}/order/${order._id}/payment/${payment._id}/receipt`,
						qrcodeLink: `${ORIGIN}/order/${order._id}/payment/${payment._id}/qrcode`,
						paymentStatus: t('order.paymentStatus.' + payment.status),
						paymentAddress: payment.address,
						amount: payment.price.amount.toLocaleString(order.locale || 'en', {
							maximumFractionDigits: FRACTION_DIGITS_PER_CURRENCY[payment.price.currency],
							minimumFractionDigits: FRACTION_DIGITS_PER_CURRENCY[payment.price.currency]
						}),
						currency: payment.price.currency,
						// Instructions snapshotted on the payment, for the pending.custom template.
						customPaymentInstructions: payment.customPaymentMethod?.instructions ?? ''
					};
					if (email) {
						await queueEmail(email, templateKey, vars, {
							session,
							...(!!runtimeConfig.sellerIdentity?.contact.email &&
								runtimeConfig.copyOrderEmailsToAdmin && {
									bcc: runtimeConfig.sellerIdentity?.contact.email
								})
						});
					} else if (
						runtimeConfig.sellerIdentity?.contact.email &&
						runtimeConfig.copyOrderEmailsToAdmin
					) {
						await queueEmail(runtimeConfig.sellerIdentity?.contact.email, templateKey, vars, {
							session
						});
					}
				}
				//#endregion

				if (!silent && payment.status === 'paid' && isOrderFullyPaid(order)) {
					await notifyAdminsOrderFullyPaidViaNostr(order, payment, session);
				}

				await collections.orders.updateOne(
					{
						_id: order._id,
						'payments._id': payment._id
					},
					{
						$set: {
							'payments.$.lastStatusNotified': payment.status
						}
					},
					{
						session
					}
				);
			});
		}

		// Maybe not needed when order.payment.status === "paid"
		await Promise.all(order.items.map((item) => refreshAvailableStockInDb(item.product._id)));
	} finally {
		processingIds.delete(order._id.toString());
	}
}

const npubSchema = z.string().startsWith('npub1', 'Invalid npub format');

/**
 * Sends a Nostr DM to every configured admin npub when an order transitions to
 * fully paid. Idempotent across the payments loop: if the order was already
 * fully paid before `payment` flipped to 'paid', no DM is sent — that earlier
 * payment is the one that completed the order.
 */
async function notifyAdminsOrderFullyPaidViaNostr(
	order: Order,
	payment: Order['payments'][number],
	session: ClientSession
): Promise<void> {
	const wasAlreadyFullyPaid = isOrderFullyPaid({
		...order,
		payments: order.payments.filter((p) => !p._id.equals(payment._id))
	});
	if (wasAlreadyFullyPaid) {
		return;
	}

	const validNpubs = runtimeConfig.orderFullyPaidNotificationNpubs.filter((npub) => {
		const result = npubSchema.safeParse(npub);
		if (!result.success) {
			console.warn(`Skipping invalid npub in orderFullyPaidNotificationNpubs: ${npub}`);
		}
		return result.success;
	});
	if (validNpubs.length === 0) {
		return;
	}

	const total = order.currencySnapshot.main.totalPrice;
	const formatted = total.amount.toLocaleString(order.locale || 'en', {
		maximumFractionDigits: FRACTION_DIGITS_PER_CURRENCY[total.currency],
		minimumFractionDigits: FRACTION_DIGITS_PER_CURRENCY[total.currency]
	});
	const content = `Order #${order.number} was fully paid, total amount ${formatted} ${total.currency}`;

	await Promise.all(
		validNpubs.map((dest) =>
			collections.nostrNotifications.insertOne(
				{
					_id: new ObjectId(),
					createdAt: new Date(),
					kind: Kind.EncryptedDirectMessage,
					updatedAt: new Date(),
					content,
					dest
				},
				{ session }
			)
		)
	);
}
