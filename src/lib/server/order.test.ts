import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isHttpError } from '@sveltejs/kit';
import { cleanDb, createDiscount, createPaidSubscription } from './test-utils';
import { collections } from './database';
import { ObjectId } from 'mongodb';
import {
	TEST_DIGITAL_PRODUCT,
	TEST_DIGITAL_PRODUCT_UNLIMITED,
	TEST_DISCOUNTED_PRODUCT,
	TEST_PHYSICAL_PRODUCT,
	TEST_SUBSCRIPTION_PRODUCT,
	TEST_VARIATION_PRODUCT
} from './seed/product';
import {
	addOrderPayment,
	createOrder,
	lastInvoiceNumber,
	onOrderPayment,
	onOrderPaymentFailed
} from './orders';
import { orderAmountWithNoPaymentsCreated, orderIndividualItemPrice } from '$lib/types/Order';
import { runtimeConfig } from './runtime-config';
import type { Product } from '$lib/types/Product';
import { POS_ROLE_ID } from '$lib/types/User';
import { toCurrency } from '$lib/utils/toCurrency';

describe('order', () => {
	beforeEach(async () => {
		await cleanDb();
		await collections.products.insertMany([
			TEST_DIGITAL_PRODUCT,
			TEST_DIGITAL_PRODUCT_UNLIMITED,
			TEST_SUBSCRIPTION_PRODUCT,
			TEST_DISCOUNTED_PRODUCT,
			TEST_PHYSICAL_PRODUCT,
			TEST_VARIATION_PRODUCT
		]);
	});

	describe('onOrderPaid', () => {
		it('should save currency snapshot', async () => {
			const orderId = await createOrder(
				[
					{
						product: TEST_DIGITAL_PRODUCT,
						quantity: 1
					}
				],
				'point-of-sale',
				{
					locale: 'en',
					user: {
						sessionId: 'test-session-id'
					},
					shippingAddress: null,
					userVatCountry: 'FR'
				}
			);

			let order = await collections.orders.findOne({ _id: orderId });

			if (!order) {
				throw new Error('Order not found');
			}

			await onOrderPayment(order, order.payments[0], order.payments[0].price);

			order = await collections.orders.findOne({ _id: orderId });

			expect(order?.currencySnapshot).toBeDefined();
			expect(order?.currencySnapshot?.main.totalReceived).toBeDefined();
			expect(order?.currencySnapshot?.priceReference.totalReceived).toBeDefined();
			expect(order?.currencySnapshot?.secondary?.totalReceived).toBeDefined();

			// Issue #2492: order.vat holds only the {rate, country} breakdown — never a monetary
			// amount, and never the internal SAT unit. Amounts live in currencySnapshot.*.vat, in a
			// real (main) currency. Guarded so it also holds for VAT-free orders.
			for (const entry of order?.vat ?? []) {
				expect(entry).not.toHaveProperty('price');
				expect(entry).not.toHaveProperty('partialPrice');
				expect(entry).toMatchObject({ rate: expect.any(Number), country: expect.any(String) });
			}
			for (const amount of order?.currencySnapshot?.main.vat ?? []) {
				expect(amount.currency).not.toBe('SAT');
				expect(amount.currency).toBe(runtimeConfig.mainCurrency);
			}
		});

		it('logs the payment of a shop that charges no VAT', async () => {
			runtimeConfig.vatExempted = true;
			try {
				const orderId = await createOrder(
					[
						{
							product: TEST_DIGITAL_PRODUCT,
							quantity: 1
						}
					],
					'point-of-sale',
					{
						locale: 'en',
						user: {
							sessionId: 'test-session-id'
						},
						shippingAddress: null,
						userVatCountry: 'FR'
					}
				);

				const order = await collections.orders.findOne({ _id: orderId });

				if (!order) {
					throw new Error('Order not found');
				}

				await onOrderPayment(order, order.payments[0], order.payments[0].price);

				const logged = await collections.accountingLogs
					.find({ objectId: orderId, objectType: 'order' })
					.map((log) => log.eventType)
					.toArray();

				for (const eventType of ['paymentCall', 'paymentDone', 'orderPaid']) {
					expect(logged).toContain(eventType);
				}
			} finally {
				runtimeConfig.vatExempted = false;
			}
		});

		it('should increase the invoice number each time', async () => {
			const order1Id = await createOrder(
				[
					{
						product: TEST_DIGITAL_PRODUCT,
						quantity: 1
					}
				],
				'point-of-sale',
				{
					locale: 'en',
					user: {
						sessionId: 'test-session-id'
					},
					shippingAddress: null,
					userVatCountry: 'FR'
				}
			);

			const order2Id = await createOrder(
				[
					{
						product: TEST_DIGITAL_PRODUCT,
						quantity: 1
					}
				],
				'point-of-sale',
				{
					locale: 'en',
					user: {
						sessionId: 'test-session-id'
					},
					shippingAddress: null,
					userVatCountry: 'FR'
				}
			);

			let order1 = await collections.orders.findOne({ _id: order1Id });
			if (!order1) {
				throw new Error('Order 1 not found');
			}

			let order2 = await collections.orders.findOne({ _id: order2Id });
			if (!order2) {
				throw new Error('Order 2 not found');
			}

			expect(order1.payments[0].invoice?.number).toBeUndefined();
			expect(order2.payments[0].invoice?.number).toBeUndefined();

			await onOrderPayment(order2, order2.payments[0], order2.payments[0].price);
			await onOrderPayment(order1, order1.payments[0], order1.payments[0].price);

			order1 = await collections.orders.findOne({ _id: order1Id });
			expect(order1?.payments[0].invoice?.number).toBe(2);
			order2 = await collections.orders.findOne({ _id: order2Id });
			expect(order2?.payments[0].invoice?.number).toBe(1);

			const order3Id = await createOrder(
				[
					{
						product: TEST_DIGITAL_PRODUCT,
						quantity: 1
					}
				],
				'point-of-sale',
				{
					locale: 'en',
					user: {
						sessionId: 'test-session-id'
					},
					shippingAddress: null,
					userVatCountry: 'FR'
				}
			);

			let order3 = await collections.orders.findOne({ _id: order3Id });

			if (!order3) {
				throw new Error('Order 3 not found');
			}

			await onOrderPayment(order3, order3.payments[0], order3.payments[0].price);

			order3 = await collections.orders.findOne({ _id: order3Id });

			expect(order3?.payments[0].invoice?.number).toBe(3);
		});
	});

	it('should show correct last invoice number when multiple payments', async () => {
		const order1Id = await createOrder(
			[
				{
					product: TEST_DIGITAL_PRODUCT,
					quantity: 1,
					depositPercentage: 50
				}
			],
			'point-of-sale',
			{
				locale: 'en',
				user: {
					sessionId: 'test-session-id'
				},
				shippingAddress: null,
				userVatCountry: 'FR'
			}
		);

		const order2Id = await createOrder(
			[
				{
					product: TEST_DIGITAL_PRODUCT,
					quantity: 1
				}
			],
			'point-of-sale',
			{
				locale: 'en',
				user: {
					sessionId: 'test-session-id'
				},
				shippingAddress: null,
				userVatCountry: 'FR'
			}
		);

		let order1 = await collections.orders.findOne({ _id: order1Id });
		if (!order1) {
			throw new Error('Order 1 not found');
		}

		await addOrderPayment(order1, 'point-of-sale', {
			amount: orderAmountWithNoPaymentsCreated(order1),
			currency: order1.currencySnapshot.main.totalPrice.currency
		});

		let order2 = await collections.orders.findOne({ _id: order2Id });
		if (!order2) {
			throw new Error('Order 2 not found');
		}

		expect(order1.payments[0].invoice?.number).toBeUndefined();
		expect(order2.payments[0].invoice?.number).toBeUndefined();

		await onOrderPayment(order1, order1.payments[0], order1.payments[0].price);
		await onOrderPayment(order2, order2.payments[0], order2.payments[0].price);

		order1 = await collections.orders.findOne({ _id: order1Id });
		expect(order1?.payments[0].invoice?.number).toBe(1);
		expect(order1?.payments[0].currencySnapshot.main.previouslyPaid?.amount).toBe(0);
		expect(order1?.currencySnapshot.main.totalPrice.amount).toBe(0.004);
		// 50% of 0.004
		expect(order1?.payments[0].currencySnapshot.main.remainingToPay?.amount).toBe(0.002);
		order2 = await collections.orders.findOne({ _id: order2Id });
		expect(order2?.payments[0].invoice?.number).toBe(2);

		expect(await lastInvoiceNumber()).toBe(2);

		if (!order1) {
			throw new Error('Order 1 not found');
		}

		await onOrderPayment(order1, order1.payments[1], order1.payments[1].price);

		order1 = await collections.orders.findOne({ _id: order1Id });
		expect(await lastInvoiceNumber()).toBe(3);
		expect(order1?.payments[1].invoice?.number).toBe(3);
	});

	it('allows onLocation createOrder without shippingAddress for a shippable product', async () => {
		const orderId = await createOrder(
			[
				{
					product: TEST_PHYSICAL_PRODUCT,
					quantity: 1
				}
			],
			'point-of-sale',
			{
				locale: 'en',
				user: {
					sessionId: 'test-session-id',
					userHasPosOptions: true
				},
				shippingAddress: null,
				onLocation: true,
				userVatCountry: 'FR'
			}
		);

		const order = await collections.orders.findOne({ _id: orderId });
		expect(order).toBeTruthy();
		expect(order?.onLocation).toBe(true);
		expect(order?.shippingAddress).toBeUndefined();
		expect(order?.items[0]?.product.shipping).toBe(true);
	});

	it('still requires shippingAddress for shippable products when not onLocation', async () => {
		await expect(
			createOrder(
				[
					{
						product: TEST_PHYSICAL_PRODUCT,
						quantity: 1
					}
				],
				'point-of-sale',
				{
					locale: 'en',
					user: {
						sessionId: 'test-session-id',
						userHasPosOptions: true
					},
					shippingAddress: null,
					userVatCountry: 'FR'
				}
			)
		).rejects.toMatchObject({ status: 400, body: { message: 'Shipping address is required' } });
	});

	describe('variation pricing', () => {
		function orderPint(customPrice?: { amount: number; currency: 'EUR' }) {
			return createOrder(
				[
					{
						product: TEST_VARIATION_PRODUCT,
						quantity: 1,
						chosenVariations: { Size: 'pint' },
						...(customPrice && { customPrice })
					}
				],
				'point-of-sale',
				{
					locale: 'en',
					user: { sessionId: 'test-session-id', userHasPosOptions: true },
					shippingAddress: null,
					userVatCountry: 'FR'
				}
			);
		}

		/** Test shops do not all count in EUR, so expectations are stated in the main currency. */
		function inMainCurrency(amountEur: number) {
			return toCurrency(runtimeConfig.mainCurrency, amountEur, 'EUR');
		}

		/** The line price every reader computes — invoices, tickets, the API DTOs. */
		async function linePrice(customPrice?: { amount: number; currency: 'EUR' }) {
			const order = await collections.orders.findOne({ _id: await orderPint(customPrice) });
			if (!order) {
				throw new Error('order not found');
			}
			return orderIndividualItemPrice(order.items[0], 'main');
		}

		it('prices an unpriced line from the chosen variations', async () => {
			expect(await linePrice()).toBe(inMainCurrency(150));
		});

		it('keeps the price the caller charged', async () => {
			// The till rang up 120. Recomputing the catalogue's 150 leaves the line above its own
			// order: the total is settled before this point and keeps what the caller charged.
			expect(await linePrice({ amount: 120, currency: 'EUR' })).toBe(inMainCurrency(120));
		});

		it('still refuses variations that do not match the product', async () => {
			await expect(
				createOrder([{ product: TEST_VARIATION_PRODUCT, quantity: 1 }], 'point-of-sale', {
					locale: 'en',
					user: { sessionId: 'test-session-id', userHasPosOptions: true },
					shippingAddress: null,
					userVatCountry: 'FR'
				})
			).rejects.toMatchObject({
				status: 400,
				body: { message: 'error matching on variations choice' }
			});
		});
	});

	describe('isBillingAddressMandatory', () => {
		function counterSale(channel: 'pos-touch' | 'api' | 'web' | undefined) {
			return createOrder([{ product: TEST_DIGITAL_PRODUCT, quantity: 1 }], 'point-of-sale', {
				locale: 'en',
				user: { sessionId: 'test-session-id', userHasPosOptions: true },
				shippingAddress: null,
				userVatCountry: 'FR',
				...(channel && { channel })
			});
		}

		beforeEach(() => {
			runtimeConfig.isBillingAddressMandatory = true;
		});

		afterEach(() => {
			runtimeConfig.isBillingAddressMandatory = false;
		});

		it.each(['pos-touch', 'api'] as const)('does not reach the %s counter', async (channel) => {
			await expect(counterSale(channel)).resolves.toBeTruthy();
		});

		it.each(['web', undefined] as const)('still applies to %s', async (channel) => {
			await expect(counterSale(channel)).rejects.toMatchObject({
				status: 400,
				body: { message: 'Missing billing address for deliveryless order' }
			});
		});
	});

	it('should allow free method payment when only item is fully discounted due to an active subscription', async () => {
		await createPaidSubscription(TEST_SUBSCRIPTION_PRODUCT._id, {
			sessionId: 'test-session-id'
		});
		await createDiscount({
			discountedProductId: TEST_DISCOUNTED_PRODUCT._id,
			subscriptionProductId: TEST_SUBSCRIPTION_PRODUCT._id,
			percentage: 100
		});

		const orderId = await createOrder(
			[
				{
					product: TEST_DISCOUNTED_PRODUCT,
					quantity: 1
				}
			],
			'free',
			{
				locale: 'en',
				user: {
					sessionId: 'test-session-id'
				},
				notifications: {
					paymentStatus: {
						npub: 'test-npub'
					}
				},
				userVatCountry: 'FR',
				shippingAddress: null
			}
		);

		const order = await collections.orders.findOne({ _id: orderId });
		expect(order?.payments[0].method).toBe('free');
		expect(order?.items[0].discountPercentage).toBe(100);
		expect(order?.currencySnapshot.main.totalPrice.amount).toBe(0);
		// This path calls onOrderPayment twice by design; the goods must still be issued, and
		// the marker that makes the second call a no-op must be set exactly once.
		expect(order?.status).toBe('paid');
		expect(order?.paidEffectsAppliedAt).toBeInstanceOf(Date);
	});

	describe('the note of an order discounted because of a subscription', () => {
		const SUBSCRIPTION_B = { ...TEST_SUBSCRIPTION_PRODUCT, _id: 'test-subscription-b', alias: [] };
		const SESSION = 'test-session-id';

		/** A member discount on the discounted product, for the subscriptions it names. */
		async function memberDiscount(subscriptionIds: string[], acceptSubscriptionInCart = true) {
			await collections.discounts.insertOne({
				_id: crypto.randomUUID(),
				name: 'members',
				productIds: [TEST_DISCOUNTED_PRODUCT._id],
				subscriptionIds,
				...(acceptSubscriptionInCart && { acceptSubscriptionInCart }),
				percentage: 50,
				mode: 'percentage',
				wholeCatalog: false,
				beginsAt: new Date(Date.now() - 86_400_000),
				endsAt: new Date(Date.now() + 86_400_000),
				createdAt: new Date(),
				updatedAt: new Date()
			});
		}

		async function orderOf(products: Product[]) {
			const orderId = await createOrder(
				products.map((product) => ({ product, quantity: 1 })),
				'point-of-sale',
				{
					locale: 'en',
					user: { sessionId: SESSION },
					notifications: { paymentStatus: { npub: 'test-npub' } },
					userVatCountry: 'FR',
					shippingAddress: null
				}
			);
			const order = await collections.orders.findOne({ _id: orderId });
			return {
				order,
				note: order?.notes?.find((note) => note.content.startsWith('Discount applied'))?.content
			};
		}

		const discountedLine = `${TEST_DISCOUNTED_PRODUCT.name} (${TEST_DISCOUNTED_PRODUCT._id}): 50%`;

		beforeEach(async () => {
			await collections.products.insertOne(SUBSCRIPTION_B);
		});

		it('names the subscription the customer already paid, with nothing about this order', async () => {
			await createPaidSubscription(TEST_SUBSCRIPTION_PRODUCT._id, { sessionId: SESSION });
			await memberDiscount([TEST_SUBSCRIPTION_PRODUCT._id]);

			const { note } = await orderOf([TEST_DISCOUNTED_PRODUCT]);

			expect(note).toBe(
				`Discount applied: ${discountedLine} because of subscription ${TEST_SUBSCRIPTION_PRODUCT._id}`
			);
		});

		it('names the subscription bought in the order, and sells that subscription at full price', async () => {
			await memberDiscount([TEST_SUBSCRIPTION_PRODUCT._id]);

			const { order, note } = await orderOf([TEST_SUBSCRIPTION_PRODUCT, TEST_DISCOUNTED_PRODUCT]);

			expect(note).toBe(
				`Discount applied: ${discountedLine} because of subscription ` +
					`${TEST_SUBSCRIPTION_PRODUCT._id} (bought in this order)`
			);
			expect(order?.items.map((item) => item.discountPercentage)).toEqual([null, 50]);
		});

		it('names a renewed subscription once, as paid', async () => {
			await createPaidSubscription(TEST_SUBSCRIPTION_PRODUCT._id, { sessionId: SESSION });
			await memberDiscount([TEST_SUBSCRIPTION_PRODUCT._id]);

			const { note } = await orderOf([TEST_SUBSCRIPTION_PRODUCT, TEST_DISCOUNTED_PRODUCT]);

			expect(note).toBe(
				`Discount applied: ${discountedLine} because of subscription ${TEST_SUBSCRIPTION_PRODUCT._id}`
			);
		});

		it('names a paid subscription and a bought one together, the bought one marked', async () => {
			await createPaidSubscription(TEST_SUBSCRIPTION_PRODUCT._id, { sessionId: SESSION });
			await memberDiscount([TEST_SUBSCRIPTION_PRODUCT._id, SUBSCRIPTION_B._id]);

			const { note } = await orderOf([SUBSCRIPTION_B, TEST_DISCOUNTED_PRODUCT]);

			expect(note).toBe(
				`Discount applied: ${discountedLine} because of subscription ` +
					`${TEST_SUBSCRIPTION_PRODUCT._id}, ${SUBSCRIPTION_B._id} (bought in this order)`
			);
		});

		it('names two subscriptions bought in the order, each marked', async () => {
			await memberDiscount([TEST_SUBSCRIPTION_PRODUCT._id, SUBSCRIPTION_B._id]);

			const { note } = await orderOf([
				TEST_SUBSCRIPTION_PRODUCT,
				SUBSCRIPTION_B,
				TEST_DISCOUNTED_PRODUCT
			]);

			expect(note).toBe(
				`Discount applied: ${discountedLine} because of subscription ` +
					`${TEST_SUBSCRIPTION_PRODUCT._id} (bought in this order), ` +
					`${SUBSCRIPTION_B._id} (bought in this order)`
			);
		});

		it('gives no discount and no note when the discount does not accept a subscription in the cart', async () => {
			await memberDiscount([TEST_SUBSCRIPTION_PRODUCT._id], false);

			const { order, note } = await orderOf([TEST_SUBSCRIPTION_PRODUCT, TEST_DISCOUNTED_PRODUCT]);

			expect(note).toBeUndefined();
			expect(order?.items.map((item) => item.discountPercentage)).toEqual([null, null]);
		});
	});

	it('issues the paid-order effects once when the transition is reached twice', async () => {
		const orderId = await createOrder(
			[{ product: TEST_DIGITAL_PRODUCT, quantity: 1 }],
			'point-of-sale',
			{
				locale: 'en',
				user: { sessionId: 'test-session-id' },
				shippingAddress: null,
				userVatCountry: 'FR'
			}
		);

		const order = await collections.orders.findOne({ _id: orderId });
		if (!order) {
			throw new Error('Order not found');
		}

		await onOrderPayment(order, order.payments[0], order.payments[0].price);
		const afterFirst = await collections.orders.findOne({ _id: orderId });
		if (!afterFirst) {
			throw new Error('Order not found after the first payment');
		}

		expect(afterFirst.status).toBe('paid');
		expect(afterFirst.paidEffectsAppliedAt).toBeInstanceOf(Date);

		// Replay the same settled payment: the order stays paid and the marker does not move.
		await onOrderPayment(afterFirst, afterFirst.payments[0], afterFirst.payments[0].price);
		const afterSecond = await collections.orders.findOne({ _id: orderId });
		expect(afterSecond?.paidEffectsAppliedAt?.getTime()).toBe(
			afterFirst.paidEffectsAppliedAt?.getTime()
		);
	});

	// Replays the payment-substitution path: cancelling the pending payment frees the amount
	// again, which is exactly what let a buyer settle an unpaid order with `free`.
	it('should refuse a free payment on an order that still owes money', async () => {
		const orderId = await createOrder(
			[
				{
					product: TEST_DIGITAL_PRODUCT,
					quantity: 1
				}
			],
			'point-of-sale',
			{
				locale: 'en',
				user: {
					sessionId: 'test-session-id'
				},
				shippingAddress: null,
				userVatCountry: 'FR'
			}
		);

		const order = await collections.orders.findOne({ _id: orderId });
		if (!order) {
			throw new Error('Order not found');
		}

		const pendingPayment = order.payments[0];
		await onOrderPaymentFailed(order, pendingPayment, 'canceled', { preserveOrderStatus: true });

		expect(orderAmountWithNoPaymentsCreated(order)).toBeGreaterThan(0);

		const err = await addOrderPayment(
			order,
			'free',
			pendingPayment.currencySnapshot.main.price
		).catch((e) => e);

		expect(isHttpError(err)).toBe(true);
		expect(err.body.message).toBe("You can't use free payment method on this order");
	});

	it('refuses to cancel a payment a stale copy still shows as pending', async () => {
		const orderId = await createOrder(
			[{ product: TEST_DIGITAL_PRODUCT, quantity: 1 }],
			'point-of-sale',
			{
				locale: 'en',
				user: { sessionId: 'stale-session-id' },
				shippingAddress: null,
				userVatCountry: 'FR'
			}
		);
		const stale = await collections.orders.findOne({ _id: orderId });
		const fresh = await collections.orders.findOne({ _id: orderId });
		if (!stale || !fresh) {
			throw new Error('Order not found');
		}

		await onOrderPayment(fresh, fresh.payments[0], fresh.payments[0].price);

		const err = await onOrderPaymentFailed(stale, stale.payments[0], 'canceled').catch((e) => e);
		expect(isHttpError(err)).toBe(true);

		const after = await collections.orders.findOne({ _id: orderId });
		expect(after?.payments[0].status).toBe('paid');
		expect(after?.status).toBe('paid');
	});

	it('places a single order when one cart is checked out twice at once', async () => {
		const user = { sessionId: 'race-session-id' };
		const { insertedId } = await collections.carts.insertOne({
			_id: new ObjectId(),
			user,
			items: [{ _id: 'line-1', productId: TEST_DIGITAL_PRODUCT._id, quantity: 1 }],
			createdAt: new Date(),
			updatedAt: new Date()
		});
		const cart = await collections.carts.findOne({ _id: insertedId });
		if (!cart) {
			throw new Error('Cart not found');
		}

		const checkout = () =>
			createOrder([{ product: TEST_DIGITAL_PRODUCT, quantity: 1 }], 'point-of-sale', {
				locale: 'en',
				user,
				cart,
				shippingAddress: null,
				userVatCountry: 'FR'
			});

		const results = await Promise.allSettled([checkout(), checkout(), checkout()]);

		expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
		expect(await collections.orders.countDocuments({ 'user.sessionId': user.sessionId })).toBe(1);
	});

	describe('subscription sold at the till', () => {
		const till = { userId: new ObjectId(), sessionId: 'till-session', userHasPosOptions: true };
		const sell = (product: Product, method: 'point-of-sale' | 'bank-transfer') =>
			createOrder([{ product, quantity: 1 }], method, {
				locale: 'en',
				user: till,
				notifications: { paymentStatus: { npub: 'npub1customer' } },
				shippingAddress: null,
				userVatCountry: 'FR'
			});

		it('refuses a subscription, whatever the payment method', async () => {
			for (const method of ['point-of-sale', 'bank-transfer'] as const) {
				await expect(sell(TEST_SUBSCRIPTION_PRODUCT, method)).rejects.toMatchObject({
					status: 400
				});
			}
			expect(await collections.orders.countDocuments()).toBe(0);
		});

		it('refuses it to an account of the point of sale role without the till flag', async () => {
			await expect(
				createOrder([{ product: TEST_SUBSCRIPTION_PRODUCT, quantity: 1 }], 'point-of-sale', {
					locale: 'en',
					user: { userId: new ObjectId(), sessionId: 'pos-role', userRoleId: POS_ROLE_ID },
					notifications: { paymentStatus: { npub: 'npub1customer' } },
					shippingAddress: null,
					userVatCountry: 'FR'
				})
			).rejects.toMatchObject({ status: 400 });
		});

		it('still sells other products', async () => {
			await sell(TEST_DIGITAL_PRODUCT, 'point-of-sale');

			expect(await collections.orders.countDocuments()).toBe(1);
		});
	});

	describe('payment methods a product accepts', () => {
		const tillOnly = { ...TEST_DIGITAL_PRODUCT, paymentMethods: ['point-of-sale' as const] };
		const orderWith = (method: 'point-of-sale' | 'bank-transfer') =>
			createOrder([{ product: tillOnly, quantity: 1 }], method, {
				locale: 'en',
				user: { sessionId: 'test-session-id' },
				shippingAddress: null,
				userVatCountry: 'FR'
			});

		it('refuses an order paid by a method one of its products does not accept', async () => {
			await expect(orderWith('bank-transfer')).rejects.toMatchObject({
				status: 400,
				body: { message: 'Payment method not available for these products' }
			});
		});

		it('creates the order with a method every product accepts', async () => {
			const orderId = await orderWith('point-of-sale');
			expect((await collections.orders.findOne({ _id: orderId }))?.payments[0].method).toBe(
				'point-of-sale'
			);
		});
	});

	describe('without a contact address', () => {
		const NO_CONTACT_PRODUCT = {
			...TEST_DIGITAL_PRODUCT,
			_id: 'no-contact-product',
			alias: ['no-contact-product'],
			allowOrderWithoutContactAddress: true
		};
		const COUNTER = {
			id: 'counter',
			label: 'Cash at the counter',
			instructions: '',
			allowOrderWithoutContactAddress: true
		};
		const CHEQUE = { id: 'cheque', label: 'Cheque', instructions: '' };
		const REFUSED = {
			status: 400,
			body: { message: expect.stringContaining('Missing npub') }
		};
		let previousMethods: typeof runtimeConfig.customPaymentMethods;
		let previousIdentity: typeof runtimeConfig.sellerIdentity;

		beforeEach(async () => {
			previousMethods = runtimeConfig.customPaymentMethods;
			runtimeConfig.customPaymentMethods = [COUNTER, CHEQUE];
			// A shop only takes bank transfers once it has given its bank account
			previousIdentity = runtimeConfig.sellerIdentity;
			runtimeConfig.sellerIdentity = {
				bank: { iban: 'FR7630001007941234567890185', bic: 'BDFEFRPP' }
			} as typeof runtimeConfig.sellerIdentity;
			await collections.products.insertOne(NO_CONTACT_PRODUCT);
		});

		afterEach(() => {
			runtimeConfig.customPaymentMethods = previousMethods;
			runtimeConfig.sellerIdentity = previousIdentity;
		});

		function order(
			items: Parameters<typeof createOrder>[0],
			paymentMethod: 'custom' | 'bank-transfer',
			customPaymentMethodId?: string
		) {
			return createOrder(items, paymentMethod, {
				locale: 'en',
				user: { sessionId: 'test-session-id' },
				shippingAddress: null,
				userVatCountry: 'FR',
				customPaymentMethodId
			});
		}

		it('accepts an allowed product paid with a custom method that allows it', async () => {
			await expect(
				order([{ product: NO_CONTACT_PRODUCT, quantity: 1 }], 'custom', COUNTER.id)
			).resolves.toEqual(expect.any(String));
		});

		it('refuses a custom method that does not allow it', async () => {
			await expect(
				order([{ product: NO_CONTACT_PRODUCT, quantity: 1 }], 'custom', CHEQUE.id)
			).rejects.toMatchObject(REFUSED);
		});

		it('refuses a bank transfer', async () => {
			await expect(
				order([{ product: NO_CONTACT_PRODUCT, quantity: 1 }], 'bank-transfer')
			).rejects.toMatchObject(REFUSED);
		});

		it('refuses a cart line that still carries a deposit', async () => {
			await expect(
				order(
					[{ product: NO_CONTACT_PRODUCT, quantity: 1, depositPercentage: 50 }],
					'custom',
					COUNTER.id
				)
			).rejects.toMatchObject(REFUSED);
		});

		it('refuses a cart that mixes in a product without the option', async () => {
			await expect(
				order(
					[
						{ product: NO_CONTACT_PRODUCT, quantity: 1 },
						{ product: TEST_DIGITAL_PRODUCT_UNLIMITED, quantity: 1 }
					],
					'custom',
					COUNTER.id
				)
			).rejects.toMatchObject(REFUSED);
		});
	});
});
