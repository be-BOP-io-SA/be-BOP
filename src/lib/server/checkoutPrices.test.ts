import { beforeEach, describe, expect, it } from 'vitest';
import { collections } from './database';
import { cleanDb } from './test-utils';
import { TEST_DISCOUNTED_PRODUCT } from './seed/product';
import { checkoutPrices } from './checkoutPrices';

const LISTED = 'listed@example.com';

function visitor(sessionId: string, clientIp: string) {
	return { sessionId, clientIp } as unknown as App.Locals;
}

/** What the checkout page gets back for the address a visitor typed. */
function pricesFor(locals: App.Locals, checkoutAddress: string) {
	return checkoutPrices({
		locals,
		items: [{ product: TEST_DISCOUNTED_PRODUCT, quantity: 1 }],
		methods: ['point-of-sale'],
		checkoutAddress
	});
}

const hasDiscount = (prices: Awaited<ReturnType<typeof pricesFor>>) =>
	Object.values(prices.discountByContext).some((byProduct) => Object.keys(byProduct).length > 0);

describe('checkoutPrices, for an address typed by a visitor who is not signed in', () => {
	beforeEach(async () => {
		await cleanDb();
		await collections.products.insertOne(TEST_DISCOUNTED_PRODUCT);
		await collections.discounts.insertOne({
			_id: crypto.randomUUID(),
			name: 'listed customers',
			productIds: [TEST_DISCOUNTED_PRODUCT._id],
			contactAddresses: [LISTED],
			percentage: 20,
			mode: 'percentage',
			wholeCatalog: false,
			beginsAt: new Date(Date.now() - 86_400_000),
			endsAt: new Date(Date.now() + 86_400_000),
			createdAt: new Date(),
			updatedAt: new Date()
		});
	});

	it('gives the discount to a listed address, and none to another one', async () => {
		const locals = visitor('customer-session', '203.0.113.10');

		expect(hasDiscount(await pricesFor(locals, LISTED))).toBe(true);
		expect(hasDiscount(await pricesFor(locals, 'someone@example.com'))).toBe(false);
	});

	it('still gives it to a customer who retypes their address, or comes back to it', async () => {
		const locals = visitor('returning-session', '203.0.113.11');
		await pricesFor(locals, 'first@example.com');
		await pricesFor(locals, LISTED);
		await pricesFor(locals, 'second@example.com');

		expect(hasDiscount(await pricesFor(locals, LISTED))).toBe(true);
	});

	it('tells a listed address from another one to nobody who has tried too many', async () => {
		const prober = visitor('prober-session', '203.0.113.12');
		for (let i = 0; i < 5; i++) {
			await pricesFor(prober, `guess${i}@example.com`);
		}

		const listed = await pricesFor(prober, LISTED);
		const other = await pricesFor(prober, 'another@example.com');

		expect(hasDiscount(listed)).toBe(false);
		expect(listed).toEqual(other);
	});

	it('stops a prober who opens a new session at each address, and leaves other connections alone', async () => {
		const ip = '198.51.100.20';
		for (let i = 0; i < 15; i++) {
			await pricesFor(visitor(`bot-${i}`, ip), `guess${i}@example.com`);
		}

		expect(hasDiscount(await pricesFor(visitor('bot-last', ip), LISTED))).toBe(false);
		expect(hasDiscount(await pricesFor(visitor('someone-else', '203.0.113.13'), LISTED))).toBe(
			true
		);
	});
});
