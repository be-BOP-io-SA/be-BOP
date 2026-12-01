import { beforeEach, describe, expect, it } from 'vitest';
import { ObjectId } from 'mongodb';
import { collections } from './database';
import { cleanDb, createPaidSubscription, insertTestOrder } from './test-utils';
import { TEST_DIGITAL_PRODUCT_UNLIMITED, TEST_SUBSCRIPTION_PRODUCT } from './seed/product';
import { evaluateSaleLocks, remainingForUser, type SaleLockContext } from './saleLock';
import { addToCartInDb, cartErrorBody, checkCartItems } from './cart';
import type { Product } from '$lib/types/Product';
import type { UserIdentifier } from '$lib/types/UserIdentifier';
import { POS_ROLE_ID, SUPER_ADMIN_ROLE_ID } from '$lib/types/User';

function product(id: string, settings: Partial<Product>): Product {
	return { ...TEST_DIGITAL_PRODUCT_UNLIMITED, _id: id, alias: [id], ...settings };
}

function list(sources: Partial<NonNullable<Product['whitelist']>>) {
	return { emails: [], npubs: [], subscriptionProductIds: [], allowEmployees: false, ...sources };
}

const PLAIN = product('plain', {});
const LOGIN = product('login', { requiresAuthentication: true });
const LISTED = product('listed', { whitelist: list({ emails: ['alice@example.com'] }) });
const EMPTY_LIST = product('empty-list', { whitelist: list({}) });
const SUBSCRIBERS = product('subscribers', {
	whitelist: list({ subscriptionProductIds: [TEST_SUBSCRIPTION_PRODUCT._id] })
});
const EMPLOYEES = product('employees', { whitelist: list({ allowEmployees: true }) });
const CAPPED = product('capped', { maxQuantityPerUser: 2 });
const CAPPED_WAIVED = product('capped-waived', {
	maxQuantityPerUser: 2,
	posOverridesMaxQuantityPerUser: true
});

const anonymous: UserIdentifier = { sessionId: 'anonymous-session' };
const alice: UserIdentifier = { userId: new ObjectId(), email: 'alice@example.com' };
const bob: UserIdentifier = { userId: new ObjectId(), email: 'bob@example.com' };
const employee: UserIdentifier = { userId: new ObjectId(), userRoleId: SUPER_ADMIN_ROLE_ID };
const seller: UserIdentifier = {
	userId: new ObjectId(),
	userRoleId: POS_ROLE_ID,
	userHasPosOptions: true
};

async function codesFor(item: Product, user: UserIdentifier, context?: SaleLockContext) {
	const locks = await evaluateSaleLocks([item], user, context);
	return (locks.get(item._id) ?? []).map((lock) => lock.code);
}

/** The context of adding units of products, on top of an empty cart. */
function adding(quantityByProductId: Record<string, number>): SaleLockContext {
	return { extraQuantityByProductId: quantityByProductId };
}

/** A visitor who is not signed in, judged on the address they typed at checkout. */
function typedAtCheckout(item: Product, address: string) {
	return codesFor(item, anonymous, { checkoutAddress: address });
}

/** An order of this person for this product, paid or still awaiting payment. */
async function ordered(
	productId: string,
	user: UserIdentifier,
	quantity: number,
	status: 'paid' | 'pending'
) {
	const order = await insertTestOrder({ status, user });
	await collections.orders.updateOne(
		{ _id: order._id },
		{ $set: { 'items.0.product._id': productId, 'items.0.quantity': quantity } }
	);
}

/** The code of the refusal a cart function threw, or undefined when it let the product through. */
async function refusalOf(call: () => Promise<unknown>) {
	try {
		await call();
		return undefined;
	} catch (err) {
		const code = cartErrorBody(err)?.code;
		if (!code) {
			throw err;
		}
		return code;
	}
}

function addToCart(item: Product, quantity: number, user: UserIdentifier) {
	return refusalOf(() => addToCartInDb(item, quantity, { user, mode: 'eshop' }));
}

function checkCart(
	item: Product,
	quantity: number,
	opts: { user: UserIdentifier; checkoutAddress?: string; typedAddressWithheld?: boolean }
) {
	return refusalOf(() => checkCartItems([{ quantity, product: item }], opts));
}

beforeEach(async () => {
	await cleanDb();
	await collections.products.insertMany([
		PLAIN,
		LOGIN,
		LISTED,
		EMPTY_LIST,
		SUBSCRIBERS,
		EMPLOYEES,
		CAPPED,
		CAPPED_WAIVED,
		TEST_SUBSCRIPTION_PRODUCT
	]);
});

describe('evaluateSaleLocks', () => {
	it('lets anyone buy a product without a lock', async () => {
		expect(await codesFor(PLAIN, anonymous)).toEqual([]);
	});

	describe('the customer must be authenticated', () => {
		it('turns a visitor who is not signed in away', async () => {
			expect(await codesFor(LOGIN, anonymous)).toEqual(['LOGIN_REQUIRED']);
		});

		it('lets a signed-in customer and an employee through', async () => {
			expect(await codesFor(LOGIN, bob)).toEqual([]);
			expect(await codesFor(LOGIN, employee)).toEqual([]);
		});
	});

	describe('the list of customers allowed', () => {
		it('lets a signed-in customer whose e-mail is listed through, and no one else', async () => {
			expect(await codesFor(LISTED, alice)).toEqual([]);
			expect(await codesFor(LISTED, bob)).toEqual(['NOT_WHITELISTED']);
		});

		it('judges a visitor who is not signed in on the address typed at checkout', async () => {
			// Before checkout nothing says who they are, so the list does not stop them yet.
			expect(await codesFor(LISTED, anonymous)).toEqual([]);
			expect(await typedAtCheckout(LISTED, 'alice@example.com')).toEqual([]);
			expect(await typedAtCheckout(LISTED, 'bob@example.com')).toEqual(['NOT_WHITELISTED']);
		});

		it('does not compare the address typed by a visitor who tried too many with the list', async () => {
			const withheld = { checkoutAddress: 'alice@example.com', typedAddressWithheld: true };
			// Listed or not, the answer is the same: the address opens nothing, and says nothing.
			expect(await codesFor(LISTED, anonymous, withheld)).toEqual(['NOT_WHITELISTED']);
			expect(
				await codesFor(LISTED, anonymous, { ...withheld, checkoutAddress: 'bob@example.com' })
			).toEqual(['NOT_WHITELISTED']);
		});

		it('lets nobody through when every source is empty', async () => {
			expect(await codesFor(EMPTY_LIST, alice)).toEqual(['NOT_WHITELISTED']);
		});

		it('lets the active subscribers of a chosen subscription through', async () => {
			expect(await codesFor(SUBSCRIBERS, bob)).toEqual(['NOT_WHITELISTED']);
			await createPaidSubscription(TEST_SUBSCRIPTION_PRODUCT._id, bob);
			expect(await codesFor(SUBSCRIBERS, bob)).toEqual([]);
		});

		it('lets employees through only when the list says so', async () => {
			expect(await codesFor(EMPLOYEES, employee)).toEqual([]);
			expect(await codesFor(LISTED, employee)).toEqual(['NOT_WHITELISTED']);
		});
	});

	describe('the maximum quantity per person', () => {
		it('asks a visitor who is not signed in to authenticate first', async () => {
			expect(await codesFor(CAPPED, anonymous)).toEqual(['LOGIN_REQUIRED']);
		});

		it('counts the units being added', async () => {
			expect(await codesFor(CAPPED, bob, adding({ capped: 2 }))).toEqual([]);
			expect(await codesFor(CAPPED, bob, adding({ capped: 3 }))).toEqual(['MAX_PER_USER']);
		});

		it('counts paid orders and orders awaiting payment across the history', async () => {
			await ordered('capped', bob, 1, 'paid');
			await ordered('capped', bob, 1, 'pending');
			expect(await codesFor(CAPPED, bob, adding({ capped: 1 }))).toEqual(['MAX_PER_USER']);
			// Someone else's orders do not count.
			expect(await codesFor(CAPPED, alice, adding({ capped: 1 }))).toEqual([]);
		});

		// The person is every identifier they have, not only the account they are signed in to now.
		const everywhere: UserIdentifier = {
			userId: new ObjectId(),
			email: 'bob@example.com',
			secondaryEmails: ['bob@work.example.com'],
			npub: 'npub1bob',
			sessionId: 'bob-session',
			ssoIds: ['github:bob']
		};
		const identifiers = [
			['e-mail', { email: 'bob@example.com' }],
			['second e-mail', { email: 'bob@work.example.com' }],
			['npub', { npub: 'npub1bob' }],
			['session', { sessionId: 'bob-session' }],
			['SSO id', { ssoIds: ['github:bob'] }]
		] satisfies Array<[string, UserIdentifier]>;

		it.each(identifiers)(
			'counts the units ordered under their %s before they signed in',
			async (_identifier, orderedAs) => {
				await ordered('capped', orderedAs, 2, 'paid');

				expect(await codesFor(CAPPED, everywhere, adding({ capped: 1 }))).toEqual(['MAX_PER_USER']);
				expect(await codesFor(CAPPED, alice, adding({ capped: 1 }))).toEqual([]);
			}
		);

		it.each(identifiers)(
			'leaves the quantity picker the units left after those ordered under their %s',
			async (_identifier, orderedAs) => {
				await ordered('capped', orderedAs, 1, 'paid');

				expect(await remainingForUser(CAPPED, everywhere)).toBe(1);
				expect(await remainingForUser(CAPPED, alice)).toBe(2);
			}
		);

		it('steps aside at the till only where the product allows it', async () => {
			await ordered('capped', seller, 2, 'paid');
			await ordered('capped-waived', seller, 2, 'paid');
			const oneMore = adding({ capped: 1, 'capped-waived': 1 });
			expect(await codesFor(CAPPED, seller, oneMore)).toEqual(['MAX_PER_USER']);
			expect(await codesFor(CAPPED_WAIVED, seller, oneMore)).toEqual([]);
		});
	});
});

describe('addToCartInDb with sale locks', () => {
	it('refuses a locked product with the reason as a cart error', async () => {
		expect(await addToCart(LOGIN, 1, anonymous)).toBe('LOGIN_REQUIRED');
		expect(await addToCart(LISTED, 1, bob)).toBe('NOT_WHITELISTED');
	});

	it('refuses going over the maximum per person, with what the cart already holds', async () => {
		expect(await addToCart(CAPPED, 2, bob)).toBe(undefined);
		expect(await addToCart(CAPPED, 1, bob)).toBe('MAX_PER_USER');
	});

	it('adds a product the customer may buy', async () => {
		expect(await addToCart(LISTED, 1, alice)).toBe(undefined);
	});
});

describe('checkCartItems with sale locks', () => {
	it('refuses a cart filled before the customer was left off the list', async () => {
		expect(await checkCart(LISTED, 1, { user: bob })).toBe('NOT_WHITELISTED');
	});

	it('lets a visitor not signed in order with a listed address typed at checkout', async () => {
		const alices = { user: anonymous, checkoutAddress: 'alice@example.com' };
		const bobs = { user: anonymous, checkoutAddress: 'bob@example.com' };
		expect(await checkCart(LISTED, 1, alices)).toBe(undefined);
		expect(await checkCart(LISTED, 1, bobs)).toBe('NOT_WHITELISTED');
	});

	it('refuses a listed address typed by a visitor who tried too many, as it refuses any other', async () => {
		const alices = {
			user: anonymous,
			checkoutAddress: 'alice@example.com',
			typedAddressWithheld: true
		};
		const bobs = {
			user: anonymous,
			checkoutAddress: 'bob@example.com',
			typedAddressWithheld: true
		};
		expect(await checkCart(LISTED, 1, alices)).toBe('NOT_WHITELISTED');
		expect(await checkCart(LISTED, 1, bobs)).toBe('NOT_WHITELISTED');
	});

	it('counts the cart towards the maximum per person', async () => {
		await ordered('capped', bob, 1, 'paid');
		expect(await checkCart(CAPPED, 2, { user: bob })).toBe('MAX_PER_USER');
	});
});
