import { beforeEach, describe, expect, it } from 'vitest';
import { ObjectId } from 'mongodb';
import { addDays, subDays } from 'date-fns';
import { cleanDb } from './test-utils';
import { collections } from './database';
import { TEST_DIGITAL_PRODUCT_UNLIMITED } from './seed/product';
import { createOrder } from './orders';
import { cappedDiscountPerLine, discountUnitsTakenBy, selectBestDiscount } from './discount';
import type { Discount, DiscountChannel } from '$lib/types/Discount';
import type { UserIdentifier } from '$lib/types/UserIdentifier';

const PRODUCT = TEST_DIGITAL_PRODUCT_UNLIMITED;

const CAPPED: Discount = {
	_id: 'one-per-account',
	name: 'One per account',
	productIds: [PRODUCT._id],
	wholeCatalog: false,
	beginsAt: subDays(new Date(), 1),
	endsAt: addDays(new Date(), 1),
	createdAt: new Date(),
	updatedAt: new Date(),
	mode: 'percentage',
	percentage: 20,
	maxQuantityPerAccount: 1
};

const line = (quantity: number) => ({ product: PRODUCT, quantity });

function context(overrides: { isLoggedIn?: boolean; channel?: DiscountChannel } = {}) {
	return {
		userSubscriptionIds: [],
		userContactAddresses: [],
		cartItems: [{ productId: PRODUCT._id, quantity: 5 }],
		isLoggedIn: true,
		...overrides
	};
}

describe('selectBestDiscount — a discount capped per account', () => {
	it('discounts the capped units only, spread over the line', () => {
		const best = selectBestDiscount([CAPPED], [line(5)], context());
		// 20% on 1 unit out of 5: 4% on the line, 100 × 5 × 0.96 = 480 = 80 + 4 × 100
		expect(best?.discountByProduct.get(PRODUCT._id)).toBe(4);
		expect(best?.discountedUnitsByProduct.get(PRODUCT._id)).toBe(1);
	});

	it('discounts the whole line when it stays under the cap', () => {
		const best = selectBestDiscount(
			[{ ...CAPPED, maxQuantityPerAccount: 10 }],
			[line(5)],
			context()
		);
		expect(best?.discountByProduct.get(PRODUCT._id)).toBe(20);
		expect(best?.discountedUnitsByProduct.get(PRODUCT._id)).toBe(5);
	});

	it('gives nothing once the account has used its units', () => {
		const best = selectBestDiscount([CAPPED], [line(5)], {
			...context(),
			discountUnitsTaken: new Map([[`${CAPPED._id}|${PRODUCT._id}`, 1]])
		});
		expect(best).toBeNull();
	});

	it('is not given to a visitor who is not signed in', () => {
		expect(selectBestDiscount([CAPPED], [line(5)], context({ isLoggedIn: false }))).toBeNull();
	});

	it('loses to an uncapped discount that saves more', () => {
		const uncapped: Discount = { ...CAPPED, _id: 'ten-percent', percentage: 10 };
		delete uncapped.maxQuantityPerAccount;
		const best = selectBestDiscount([CAPPED, uncapped], [line(5)], context());
		expect(best?.discount._id).toBe('ten-percent');
	});
});

describe('cappedDiscountPerLine', () => {
	it('shares the units among the lines of a product, first line first', () => {
		const best = selectBestDiscount(
			[{ ...CAPPED, maxQuantityPerAccount: 3 }],
			[line(2), line(2)],
			context()
		);
		expect(
			cappedDiscountPerLine(best, [
				{ productId: PRODUCT._id, quantity: 2 },
				{ productId: PRODUCT._id, quantity: 2 }
			])
		).toEqual([
			{ _id: CAPPED._id, quantity: 2 },
			{ _id: CAPPED._id, quantity: 1 }
		]);
	});
});

describe('a discount capped per account, over orders', () => {
	beforeEach(async () => {
		await cleanDb();
		await collections.products.insertOne(PRODUCT);
		await collections.discounts.insertOne(CAPPED);
	});

	async function order(user: UserIdentifier, quantity = 5, channel?: DiscountChannel) {
		const orderId = await createOrder([line(quantity)], 'point-of-sale', {
			locale: 'en',
			user,
			shippingAddress: null,
			userVatCountry: 'FR',
			...(channel && { channel })
		});
		const created = await collections.orders.findOne({ _id: orderId });
		if (!created) {
			throw new Error('Order not found');
		}
		return created;
	}

	it('discounts one unit of the first order, and none of the next', async () => {
		const first = await order({ sessionId: 'session-1', email: 'buyer@example.com' });
		expect(first.items[0].discountPercentage).toBe(4);
		expect(first.items[0].cappedDiscount).toEqual({ _id: CAPPED._id, quantity: 1 });

		const second = await order({ sessionId: 'session-2', email: 'buyer@example.com' });
		expect(second.items[0].discountPercentage).toBeFalsy();
		expect(second.items[0].cappedDiscount).toBeUndefined();
	});

	it('recognizes the account by its SSO', async () => {
		await order({ sessionId: 'phone', ssoIds: ['google:42'] });
		const again = await order({ sessionId: 'laptop', ssoIds: ['google:42'] });
		expect(again.items[0].discountPercentage).toBeFalsy();
	});

	it('recognizes the account by a secondary e-mail', async () => {
		await order({ sessionId: 'session-1', email: 'old@example.com' });
		const again = await order({
			sessionId: 'session-2',
			ssoIds: ['github:7'],
			email: 'new@example.com',
			secondaryEmails: ['old@example.com']
		});
		expect(again.items[0].discountPercentage).toBeFalsy();
	});

	it('recognizes the account by its npub', async () => {
		await order({ sessionId: 'session-1', npub: 'npub1buyer' });
		const again = await order({ sessionId: 'session-2', npub: 'npub1buyer' });
		expect(again.items[0].discountPercentage).toBeFalsy();
	});

	it('gives the units back when the order is not paid in the end', async () => {
		const first = await order({ sessionId: 'session-1', email: 'buyer@example.com' });
		await collections.orders.updateOne({ _id: first._id }, { $set: { status: 'expired' } });

		const again = await order({ sessionId: 'session-2', email: 'buyer@example.com' });
		expect(again.items[0].cappedDiscount).toEqual({ _id: CAPPED._id, quantity: 1 });
	});

	it('does not discount a visitor who is not signed in', async () => {
		const anonymous = await order({ sessionId: 'session-1' });
		expect(anonymous.items[0].discountPercentage).toBeFalsy();
	});

	it("counts the order being rung up alone at a till, not the seller's past sales", async () => {
		const seller = { userId: new ObjectId(), userHasPosOptions: true, sessionId: 'till' };
		await order(seller, 5, 'pos-touch');
		const nextCustomer = await order(seller, 5, 'pos-touch');
		expect(nextCustomer.items[0].cappedDiscount).toEqual({ _id: CAPPED._id, quantity: 1 });
		expect(await discountUnitsTakenBy(seller, [CAPPED], 'pos-touch')).toEqual(new Map());
	});
});
