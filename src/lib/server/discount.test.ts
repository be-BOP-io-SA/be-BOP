import { describe, expect, it } from 'vitest';
import {
	discountTargetsProduct,
	evaluateDiscountConditions,
	isPublicZeroCriteriaDiscount,
	publicDiscountPriceSnapshot,
	selectBestDiscount
} from './discount';
import type { DiscountContext } from './discount';
import type { Discount } from '$lib/types/Discount';

/** Minimal valid public percentage discount; override any field per test. */
function discount(overrides: Record<string, unknown> = {}): Discount {
	return {
		_id: 'd1',
		name: 'Test',
		productIds: [],
		wholeCatalog: true,
		beginsAt: new Date('2026-01-01T00:00:00.000Z'),
		endsAt: null,
		createdAt: new Date('2026-01-01T00:00:00.000Z'),
		updatedAt: new Date('2026-01-01T00:00:00.000Z'),
		mode: 'percentage',
		percentage: 25,
		...overrides
	} as Discount;
}

describe('isPublicZeroCriteriaDiscount', () => {
	it('is true for a whole-catalog percentage discount with no conditions', () => {
		expect(isPublicZeroCriteriaDiscount(discount())).toBe(true);
	});

	it('is true when targeting specific products (no whole-catalog) with no conditions', () => {
		expect(
			isPublicZeroCriteriaDiscount(discount({ wholeCatalog: false, productIds: ['p1'] }))
		).toBe(true);
	});

	it('treats empty condition arrays as "no condition"', () => {
		expect(
			isPublicZeroCriteriaDiscount(
				discount({ subscriptionIds: [], channels: [], requiredTagIds: [] })
			)
		).toBe(true);
	});

	it('is false when it targets nothing (no whole-catalog, no products)', () => {
		expect(isPublicZeroCriteriaDiscount(discount({ wholeCatalog: false, productIds: [] }))).toBe(
			false
		);
	});

	it('is false for a freeProducts discount', () => {
		expect(
			isPublicZeroCriteriaDiscount(
				discount({ mode: 'freeProducts', quantityPerProduct: { p1: 1 } })
			)
		).toBe(false);
	});

	it.each([
		['promoCode', { promoCode: 'SAVE' }],
		['subscriptionIds', { subscriptionIds: ['sub1'] }],
		['channels', { channels: ['web'] }],
		['paymentMethods', { paymentMethods: ['cash'] }],
		['deliveryCountry', { deliveryCountry: 'FR' }],
		['billingCountry', { billingCountry: 'FR' }],
		['contactAddresses', { contactAddresses: ['a@b.com'] }],
		['requiredTagIds', { requiredTagIds: ['t1'] }],
		[
			'productCombinations',
			{ productCombinations: [{ products: [{ productId: 'p', quantity: 1 }] }] }
		]
	])('is false when %s is set', (_label, override) => {
		expect(isPublicZeroCriteriaDiscount(discount(override))).toBe(false);
	});
});

describe('publicDiscountPriceSnapshot', () => {
	it('captures the fields needed to reconstruct the public price timeline', () => {
		const begins = new Date('2026-03-01T00:00:00.000Z');
		const ends = new Date('2026-03-31T00:00:00.000Z');
		const d = discount({
			percentage: 30,
			beginsAt: begins,
			endsAt: ends,
			wholeCatalog: false,
			productIds: ['p1', 'p2']
		}) as Extract<Discount, { mode: 'percentage' }>;

		expect(publicDiscountPriceSnapshot(d)).toEqual({
			percentage: 30,
			beginsAt: begins,
			endsAt: ends,
			wholeCatalog: false,
			productIds: ['p1', 'p2']
		});
	});
});

/** Cart context with no conditions met beyond what a test sets. */
function context(overrides: Partial<DiscountContext> = {}): DiscountContext {
	return {
		userSubscriptionIds: [],
		userContactAddresses: [],
		cartItems: [],
		isLoggedIn: false,
		...overrides
	};
}

describe('evaluateDiscountConditions — required subscription', () => {
	const membership = discount({ subscriptionIds: ['membership'] });

	it('passes when the subscription is already active', () => {
		expect(
			evaluateDiscountConditions(membership, context({ userSubscriptionIds: ['membership'] }))
		).toBe(true);
	});

	it('fails when the customer has no such subscription', () => {
		expect(evaluateDiscountConditions(membership, context())).toBe(false);
	});

	// #2718: without the opt-in, a subscription sitting in the cart is not a subscription the
	// customer holds — an existing members-only discount must keep meaning paid-up members.
	it('ignores the subscription sitting in the cart by default', () => {
		expect(
			evaluateDiscountConditions(
				membership,
				context({ cartItems: [{ productId: 'membership', quantity: 1 }] })
			)
		).toBe(false);
	});

	it('accepts the subscription sitting in the cart once the shop opts in', () => {
		expect(
			evaluateDiscountConditions(
				discount({ subscriptionIds: ['membership'], acceptSubscriptionInCart: true }),
				context({ cartItems: [{ productId: 'membership', quantity: 1 }] })
			)
		).toBe(true);
	});

	it('still fails with the opt-in when neither the cart nor the customer carries it', () => {
		expect(
			evaluateDiscountConditions(
				discount({ subscriptionIds: ['membership'], acceptSubscriptionInCart: true }),
				context({ cartItems: [{ productId: 'something-else', quantity: 1 }] })
			)
		).toBe(false);
	});
});

describe('selectBestDiscount — a subscription never discounts itself', () => {
	const membersDiscount = discount({
		subscriptionIds: ['membership'],
		acceptSubscriptionInCart: true,
		percentage: 10
	});
	const membership = {
		product: {
			_id: 'membership',
			price: { amount: 50, currency: 'EUR' as const },
			type: 'subscription' as const,
			free: false,
			payWhatYouWant: false
		},
		quantity: 1
	};
	const tshirt = {
		product: {
			_id: 'tshirt',
			price: { amount: 20, currency: 'EUR' as const },
			type: 'resource' as const,
			free: false,
			payWhatYouWant: false
		},
		quantity: 1
	};
	const inCart = (items: Array<{ product: { _id: string } }>) =>
		context({
			cartItems: items.map((item) => ({ productId: item.product._id, quantity: 1 }))
		});

	it('does not discount the membership that qualifies the order', () => {
		const best = selectBestDiscount([membersDiscount], [membership], inCart([membership]));
		expect(best?.discountByProduct.get('membership') ?? 0).toBe(0);
	});

	it('does not discount the membership a member renews', () => {
		const best = selectBestDiscount(
			[discount({ subscriptionIds: ['membership'], percentage: 10 })],
			[membership, tshirt],
			context({ userSubscriptionIds: ['membership'] })
		);
		expect(best?.discountByProduct.get('tshirt')).toBe(10);
		expect(best?.discountByProduct.get('membership') ?? 0).toBe(0);
	});

	it('still discounts the product bought alongside the membership', () => {
		const best = selectBestDiscount(
			[membersDiscount],
			[membership, tshirt],
			inCart([membership, tshirt])
		);
		expect(best?.discountByProduct.get('tshirt')).toBe(10);
		expect(best?.discountByProduct.get('membership') ?? 0).toBe(0);
	});
});

describe('evaluateDiscountConditions — required product combinations', () => {
	// #2718: combinations gate the discount and are matched against the cart, so a subscription
	// works there like any other line once the admin form lets it be picked.
	const combo = discount({
		productCombinations: [{ products: [{ productId: 'membership', quantity: 1 }] }]
	});

	it('matches a subscription listed in a required combination', () => {
		expect(
			evaluateDiscountConditions(
				combo,
				context({ cartItems: [{ productId: 'membership', quantity: 1 }] })
			)
		).toBe(true);
	});

	it('does not match when the combination is absent from the cart', () => {
		expect(evaluateDiscountConditions(combo, context())).toBe(false);
	});
});

describe('discountTargetsProduct — free, pay-what-you-want and subscription products', () => {
	const product = (overrides: Record<string, unknown> = {}) => ({
		_id: 'p1',
		tagIds: ['t1'],
		type: 'resource' as const,
		free: false,
		payWhatYouWant: false,
		...overrides
	});
	const wholeCatalog = discount({ wholeCatalog: true });
	const byTag = discount({ wholeCatalog: false, requiredTagIds: ['t1'] });

	it('reaches a regular product through the whole catalog or a tag', () => {
		expect(discountTargetsProduct(wholeCatalog, product())).toBe(true);
		expect(discountTargetsProduct(byTag, product())).toBe(true);
	});

	for (const [label, overrides] of [
		['a subscription', { type: 'subscription' }],
		['a free product', { free: true }],
		['a pay-what-you-want product', { payWhatYouWant: true }]
	] as const) {
		it(`never reaches ${label} through the whole catalog`, () => {
			expect(discountTargetsProduct(wholeCatalog, product(overrides))).toBe(false);
		});

		it(`never reaches ${label} through a tag`, () => {
			expect(discountTargetsProduct(byTag, product(overrides))).toBe(false);
		});
	}

	it('leaves the membership at full price when a required combination asks for it', () => {
		const membership = {
			product: {
				...product({ _id: 'membership', type: 'subscription' }),
				price: { amount: 50, currency: 'EUR' as const }
			},
			quantity: 1
		};
		const tshirt = {
			product: { ...product({ _id: 'tshirt' }), price: { amount: 20, currency: 'EUR' as const } },
			quantity: 1
		};
		const best = selectBestDiscount(
			[
				discount({
					percentage: 10,
					productCombinations: [{ products: [{ productId: 'membership', quantity: 1 }] }]
				})
			],
			[membership, tshirt],
			context({
				cartItems: [
					{ productId: 'membership', quantity: 1 },
					{ productId: 'tshirt', quantity: 1 }
				]
			})
		);
		expect(best?.discountByProduct.get('tshirt')).toBe(10);
		expect(best?.discountByProduct.get('membership') ?? 0).toBe(0);
	});
});

describe('selectBestDiscount — cumulative discounts (#2909)', () => {
	const product = (id: string, amount: number) => ({
		product: {
			_id: id,
			price: { amount, currency: 'EUR' as const },
			type: 'resource' as const,
			free: false,
			payWhatYouWant: false
		},
		quantity: 1
	});
	const mug = product('mug', 20);
	const tshirt = product('tshirt', 30);
	const onMug = discount({
		_id: 'on-mug',
		wholeCatalog: false,
		productIds: ['mug'],
		percentage: 20
	});
	const onTshirt = discount({
		_id: 'on-tshirt',
		wholeCatalog: false,
		productIds: ['tshirt'],
		percentage: 30
	});

	it('applies only the biggest discount when they are not combined', () => {
		const best = selectBestDiscount([onMug, onTshirt], [mug, tshirt], context(), []);
		expect(best?.discount._id).toBe('on-tshirt');
		expect(best?.discountByProduct.get('mug') ?? 0).toBe(0);
		expect(best?.discountByProduct.get('tshirt')).toBe(30);
	});

	it('applies the discounts of a combination together, each on its own product', () => {
		const best = selectBestDiscount(
			[onMug, onTshirt],
			[mug, tshirt],
			context(),
			[['on-mug', 'on-tshirt']]
		);
		expect(best?.discountByProduct.get('mug')).toBe(20);
		expect(best?.discountByProduct.get('tshirt')).toBe(30);
		expect(best?.discount._id).toBe('on-tshirt');
		expect(best?.discounts.map((d) => d._id)).toEqual(['on-tshirt', 'on-mug']);
	});

	it('keeps the biggest discount on a product two of them reach, without adding them up', () => {
		const twentyOnBoth = discount({
			_id: 'twenty',
			wholeCatalog: false,
			productIds: ['mug', 'tshirt'],
			percentage: 20
		});
		const thirtyOnTshirt = discount({
			_id: 'thirty',
			wholeCatalog: false,
			productIds: ['tshirt'],
			percentage: 30
		});
		const best = selectBestDiscount(
			[twentyOnBoth, thirtyOnTshirt],
			[mug, tshirt],
			context(),
			[['twenty', 'thirty']]
		);
		expect(best?.discountByProduct.get('tshirt')).toBe(30);
		expect(best?.discountByProduct.get('mug')).toBe(20);
	});

	it('leaves out a discount of the combination that does not apply', () => {
		const best = selectBestDiscount(
			[onMug, discount({ ...onTshirt, promoCode: 'SECRET' })],
			[mug, tshirt],
			context(),
			[['on-mug', 'on-tshirt']]
		);
		expect(best?.discounts.map((d) => d._id)).toEqual(['on-mug']);
		expect(best?.discountByProduct.get('tshirt') ?? 0).toBe(0);
	});
});
