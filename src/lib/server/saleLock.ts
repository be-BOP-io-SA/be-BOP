import { subSeconds } from 'date-fns';
import type { ClientSession } from 'mongodb';
import type { PaidSubscription } from '$lib/types/PaidSubscription';
import type { Product } from '$lib/types/Product';
import {
	DEFAULT_MAX_QUANTITY_PER_ORDER,
	MAX_QUANTITY_PER_USER_FOR_SUBSCRIPTION,
	maxQuantityPerUser,
	requiresAuthenticationToOrder
} from '$lib/types/Product';
import type { UserIdentifier } from '$lib/types/UserIdentifier';
import { CUSTOMER_ROLE_ID, POS_ROLE_ID } from '$lib/types/User';
import { collections } from './database';
import { collectUserAddresses, isAuthenticated } from './discount';
import { currentFundingReminderSeconds } from './subscriptions';
import { subscriptionRightsQuery, userQuery } from './user';

/**
 * A sale lock is a per-product rule that answers one question: may *this* customer buy *this*
 * product right now? Three rules share the mechanism — sign-in required, a list of customers,
 * a maximum per person — and the evaluator answers the stock and the maximum per order with
 * them, so the customer reads every reason the same way.
 *
 * The evaluator is asked by `addToCartInDb`, so the product never enters the cart; by
 * `cartLocks` and `checkCartItems`, which the cart page, the checkout page and order creation
 * call; and by the product page and the listings, to grey a CTA out before it is clicked. A
 * list the shop did not tie to signing in is answered at checkout only, on the address typed
 * there, for a visitor who is not signed in. One subscription per person is also checked by
 * order creation, through `subscriptionsAwaitingPayment` and `subscriptionOccupiesSlot`.
 */
export const SALE_LOCK_CODES = [
	'LOGIN_REQUIRED',
	'NOT_WHITELISTED',
	'MAX_PER_USER',
	'MAX_PER_ORDER',
	'OUT_OF_STOCK'
] as const;
export type SaleLockCode = (typeof SALE_LOCK_CODES)[number];

export type SaleLock = {
	code: SaleLockCode;
	/** Interpolated into `cart.error.<code>` on the front. */
	params?: Record<string, string | number>;
};

/**
 * Whether a thrown error is a sale lock. Every route that can put a product in a cart uses
 * this to send the customer to a page that explains the refusal, instead of letting a 400
 * error page do it in English.
 */
export function saleLockErrorCode(err: unknown): SaleLockCode | undefined {
	const code =
		typeof err === 'object' && err && 'body' in err
			? (err as { body?: { code?: string } }).body?.code
			: undefined;
	return code && (SALE_LOCK_CODES as readonly string[]).includes(code)
		? (code as SaleLockCode)
		: undefined;
}

export function isSaleLockError(err: unknown): boolean {
	return !!saleLockErrorCode(err);
}

/**
 * Fallback wording, for the callers that have no translation at hand — NostR, a raw API
 * client. Every surface a customer actually reads goes through `cart.error.<code>` instead.
 */
export function saleLockMessage(locks: SaleLock[], productName: string): string {
	return locks.map((lock) => saleLockReason(lock, productName)).join(' ');
}

function saleLockReason(lock: SaleLock, productName: string): string {
	switch (lock.code) {
		case 'LOGIN_REQUIRED':
			return `You need to be logged in to order: ${productName}`;
		case 'NOT_WHITELISTED':
			return `This product is reserved for selected customers: ${productName}`;
		case 'MAX_PER_USER':
			return `You have reached the maximum you can order for: ${productName}`;
		case 'MAX_PER_ORDER':
			return `You can only order ${lock.params?.max} of this product: ${productName}`;
		case 'OUT_OF_STOCK':
			return `Out of stock: ${productName}`;
		default:
			lock.code satisfies never;
			return productName;
	}
}

/**
 * Turns the admin form fields into the stored whitelist, or undefined when the product is
 * left open to everyone. The two text areas hold one address per line.
 */
export function buildProductWhitelist(fields: {
	hasWhitelist: boolean;
	whitelistEmails: string;
	whitelistNpubs: string;
	whitelistSubscriptionProductIds: string[];
	whitelistAllowEmployees: boolean;
}): Product['whitelist'] {
	if (!fields.hasWhitelist) {
		return undefined;
	}

	const splitLines = (value: string) =>
		value
			.split('\n')
			.map((line) => line.trim())
			.filter(Boolean);

	return {
		emails: splitLines(fields.whitelistEmails),
		npubs: splitLines(fields.whitelistNpubs),
		subscriptionProductIds: fields.whitelistSubscriptionProductIds.filter(Boolean),
		allowEmployees: fields.whitelistAllowEmployees
	};
}

/**
 * A product without its customer list, ready to be sent to a browser.
 *
 * The list is read here, on the server, and nowhere else: a page only ever needs to know that a
 * product is locked, never who is allowed on it.
 */
export function withoutWhitelist<T extends { whitelist?: unknown }>(
	product: T
): Omit<T, 'whitelist'> {
	const copy = { ...product };
	delete copy.whitelist;
	return copy;
}

export type ProductWithSaleLocks = Pick<
	Product,
	| '_id'
	| 'name'
	| 'type'
	| 'requiresAuthentication'
	| 'whitelist'
	| 'maxQuantityPerUser'
	| 'posOverridesMaxQuantityPerUser'
	| 'subscriptionReminderSeconds'
	| 'maxQuantityPerOrder'
	| 'stock'
	| 'stockReference'
>;

/**
 * What the evaluator reads, as a Mongo projection. Every query that loads a product for it
 * spreads this, so a field added to `ProductWithSaleLocks` cannot be forgotten in one of them.
 */
export const SALE_LOCK_PROJECTION = {
	_id: 1,
	name: 1,
	type: 1,
	requiresAuthentication: 1,
	whitelist: 1,
	maxQuantityPerUser: 1,
	posOverridesMaxQuantityPerUser: 1,
	subscriptionReminderSeconds: 1,
	maxQuantityPerOrder: 1,
	stock: 1,
	stockReference: 1
} as const satisfies Record<keyof ProductWithSaleLocks, 1>;

/** The settings of a product that decide its sale locks, as the shop last saved them. */
const STORED_SALE_LOCK_FIELDS = [
	'type',
	'requiresAuthentication',
	'whitelist',
	'maxQuantityPerUser',
	'posOverridesMaxQuantityPerUser',
	'subscriptionReminderSeconds',
	'maxQuantityPerOrder'
] as const satisfies ReadonlyArray<keyof ProductWithSaleLocks>;

/**
 * The products with their sale lock settings read from the database, whatever the page handed
 * in: no page has to remember to load them, and a page that strips the customer list before
 * sending a product to the browser cannot make the evaluator judge without it. Stock is the
 * caller's, already resolved.
 */
async function withStoredSaleLocks(
	products: ProductWithSaleLocks[],
	session?: ClientSession
): Promise<ProductWithSaleLocks[]> {
	const ids = [...new Set(products.map((product) => product._id))];
	const stored = await collections.products
		.find(
			{ _id: { $in: ids } },
			{
				session,
				projection: Object.fromEntries(STORED_SALE_LOCK_FIELDS.map((field) => [field, 1]))
			}
		)
		.toArray();
	const storedById = new Map(stored.map((product) => [product._id, product]));
	return products.map((product) => {
		const saved = storedById.get(product._id);
		return saved
			? {
					...product,
					...Object.fromEntries(STORED_SALE_LOCK_FIELDS.map((field) => [field, saved[field]]))
			  }
			: product;
	});
}

export type SaleLockContext = {
	/** Units of each product about to be added, on top of what the cart already holds. */
	extraQuantityByProductId?: Record<string, number>;
	/** Units of each product the cart already holds. Counts against the per-order cap. */
	quantityInCartByProductId?: Record<string, number>;
	/**
	 * Units of each product still sellable, this visitor's own reservations excluded — see
	 * `resolveAvailableAmounts`. Absent means the caller has nothing to say about stock.
	 */
	availableByProductId?: Record<string, number>;
	/**
	 * The contact address typed at checkout, given only once the order is being placed. A list
	 * the shop did not tie to signing in is answered on it for a visitor who is not signed in:
	 * until then nothing says who they are, so the list does not stop them.
	 */
	checkoutAddress?: string;
	/**
	 * This visitor has already had too many addresses compared with the lists (see
	 * `mayMatchTypedAddress`): the address is not compared with them, so it never opens a list.
	 * It is still the address of the order, which the subscription rights read.
	 */
	typedAddressWithheld?: boolean;
	session?: ClientSession;
};

/**
 * An employee, whatever their role. At the counter the session belongs to the seller and not
 * to the buyer, so rules that describe *the buyer* cannot be read from it.
 */
export function isEmployee(user: UserIdentifier | undefined): boolean {
	return !!user?.userRoleId && user.userRoleId !== CUSTOMER_ROLE_ID;
}

/**
 * Whether this account may use the till, by its own option or by its role: the rule
 * `hooks.server.ts` applies to `/pos`. A till rings sales up under the seller's identity.
 */
export function isPosSeller(user: UserIdentifier | undefined): boolean {
	return !!user?.userHasPosOptions || user?.userRoleId === POS_ROLE_ID;
}

function normalizeAddress(address: string): string {
	return address.trim().toLowerCase();
}

/**
 * Whether a whitelist lets a user through. Pure: the caller passes the subscriptions the user
 * holds, so a page that already loaded them does not query twice.
 *
 * The sources are a union — matching a single one is enough. A whitelist that is switched on
 * with every source empty lets nobody through, which is what an empty guest list means.
 */
export function matchesWhitelist(
	whitelist: NonNullable<Product['whitelist']>,
	user: UserIdentifier | undefined,
	activeSubscriptionProductIds: string[]
): boolean {
	if (whitelist.allowEmployees && isEmployee(user)) {
		return true;
	}

	const listed = new Set(
		[...whitelist.emails, ...whitelist.npubs].map(normalizeAddress).filter(Boolean)
	);
	if (
		listed.size &&
		collectUserAddresses(user)
			.map(normalizeAddress)
			.some((address) => listed.has(address))
	) {
		return true;
	}

	return whitelist.subscriptionProductIds.some((productId) =>
		activeSubscriptionProductIds.includes(productId)
	);
}

/**
 * Whether a subscription still occupies its holder's single slot.
 *
 * A renewal is an order like any other, so counting orders would close a subscription forever
 * the day it is first renewed. The criterion is the one `createOrder` already applies: held,
 * and not yet inside its renewal window.
 */
export function subscriptionOccupiesSlot(
	subscription: Pick<
		PaidSubscription,
		'paidUntil' | 'pricingScheduleSnapshot' | 'pricingScheduleCursor' | 'cancelledAt'
	>,
	product: { subscriptionReminderSeconds?: number },
	now = new Date()
): boolean {
	return (
		subSeconds(subscription.paidUntil, currentFundingReminderSeconds(subscription, product)) > now
	);
}

/**
 * The subscription products this person already has an order awaiting payment for. With
 * `subscriptionOccupiesSlot` on the subscription they hold, this is the whole of "one
 * subscription per person", read the same way when adding to the cart and when placing the
 * order.
 */
export async function subscriptionsAwaitingPayment(
	user: UserIdentifier,
	productIds: string[],
	session?: ClientSession
): Promise<Set<string>> {
	const rows = await collections.orders
		.aggregate<{ _id: string }>(
			[
				{
					$match: {
						...userQuery(user),
						'items.product._id': { $in: productIds },
						status: 'pending'
					}
				},
				{ $unwind: '$items' },
				{ $match: { 'items.product._id': { $in: productIds } } },
				{ $group: { _id: '$items.product._id' } }
			],
			{ session }
		)
		.toArray();
	return new Set(rows.map((row) => row._id));
}

/**
 * True when one of the three sale locks may apply, which lets callers skip their queries.
 * Stock and the maximum per order are not counted here.
 */
export function hasSaleLocks(product: ProductWithSaleLocks): boolean {
	return (
		requiresAuthenticationToOrder(product) ||
		!!product.whitelist ||
		maxQuantityPerUser(product) !== undefined
	);
}

/**
 * The verdict for each product, by product id. A product absent from the map may be bought.
 *
 * The products' sale lock settings are read once for the whole batch; every other query is
 * made once, and only when some product needs it.
 */
export async function evaluateSaleLocks(
	productsHandedIn: ProductWithSaleLocks[],
	user: UserIdentifier | undefined,
	context?: SaleLockContext
): Promise<Map<string, SaleLock[]>> {
	const locks = new Map<string, SaleLock[]>();

	if (!productsHandedIn.length) {
		return locks;
	}

	const session = context?.session;
	const products = await withStoredSaleLocks(productsHandedIn, session);
	const employee = isEmployee(user);

	// A per-person cap read from a till would count the seller instead of the buyer. Whether the
	// cap steps aside for them is the shop's call, product by product.
	const seller = isPosSeller(user);
	const capWaivedForSellerOn = (product: ProductWithSaleLocks) =>
		seller && !!product.posOverridesMaxQuantityPerUser;

	// Two different questions. Whether a subscription already occupies someone's single slot is
	// a refusal, and the browser session counts for it — that is how an anonymous buyer is
	// stopped from taking a second one. Whether a subscription lets someone through a list is a
	// right, read the way every subscriber right is: see `subscriptionRightsQuery`.
	const needsHeldSubscriptions = products.some(
		(product) => product.type === 'subscription' && maxQuantityPerUser(product) !== undefined
	);
	const subscriptions =
		needsHeldSubscriptions && user
			? await collections.paidSubscriptions
					.find({ ...userQuery(user), paidUntil: { $gt: new Date() } }, { session })
					.toArray()
			: [];

	const grantingProductIds = [
		...new Set(products.flatMap((product) => product.whitelist?.subscriptionProductIds ?? []))
	];
	const activeSubscriptionProductIds =
		grantingProductIds.length && user
			? (
					await collections.paidSubscriptions
						.find(
							{
								...subscriptionRightsQuery(user, context?.checkoutAddress),
								productId: { $in: grantingProductIds },
								paidUntil: { $gt: new Date() }
							},
							{ session, projection: { productId: 1 } }
						)
						.toArray()
			  ).map((subscription) => subscription.productId)
			: [];

	const cappedIds = products
		.filter(
			(product) =>
				product.type !== 'subscription' &&
				maxQuantityPerUser(product) !== undefined &&
				!capWaivedForSellerOn(product)
		)
		.map((product) => product._id);
	const takenByProductId = new Map<string, number>();
	if (cappedIds.length && user) {
		const rows = await collections.orders
			.aggregate<{ _id: string; total: number }>(
				[
					{
						$match: {
							...userQuery(user),
							'items.product._id': { $in: cappedIds },
							status: { $in: ['pending', 'paid'] }
						}
					},
					{ $unwind: '$items' },
					{ $match: { 'items.product._id': { $in: cappedIds } } },
					{ $group: { _id: '$items.product._id', total: { $sum: '$items.quantity' } } }
				],
				{ session }
			)
			.toArray();
		for (const row of rows) {
			takenByProductId.set(row._id, row.total);
		}
	}

	// Only reached when a subscription product carries a cap, which is always: a subscription is
	// one per person by a rule that predates all of this.
	const subscriptionIds = products
		.filter((product) => product.type === 'subscription' && !capWaivedForSellerOn(product))
		.map((product) => product._id);
	const pendingSubscriptionOrderIds =
		subscriptionIds.length && user
			? await subscriptionsAwaitingPayment(user, subscriptionIds, session)
			: new Set<string>();

	for (const product of products) {
		const productLocks = locksFor(product, user, {
			employee,
			capWaivedForSeller: capWaivedForSellerOn(product),
			activeSubscriptionProductIds,
			subscriptions,
			takenByProductId,
			pendingSubscriptionOrderIds,
			checkoutAddress: context?.checkoutAddress,
			typedAddressWithheld: !!context?.typedAddressWithheld,
			extraQuantity: context?.extraQuantityByProductId?.[product._id] ?? 0,
			quantityInCart: context?.quantityInCartByProductId?.[product._id] ?? 0,
			available: context?.availableByProductId?.[product._id]
		});
		if (productLocks.length) {
			locks.set(product._id, productLocks);
		}
	}

	return locks;
}

/**
 * Every reason this customer may not buy this product, not just the first — a product can
 * carry all three locks at once and the customer deserves to know all of them.
 *
 * One exception: while nobody is identified, the other two rules have nothing to read. Telling
 * an anonymous visitor they are "not on the list" would be a guess, and possibly a wrong one —
 * they may well be on it once logged in. So `LOGIN_REQUIRED` stands alone.
 */
function locksFor(
	product: ProductWithSaleLocks,
	user: UserIdentifier | undefined,
	ctx: {
		employee: boolean;
		capWaivedForSeller: boolean;
		activeSubscriptionProductIds: string[];
		subscriptions: PaidSubscription[];
		takenByProductId: Map<string, number>;
		pendingSubscriptionOrderIds: Set<string>;
		checkoutAddress: string | undefined;
		typedAddressWithheld: boolean;
		extraQuantity: number;
		quantityInCart: number;
		available: number | undefined;
	}
): SaleLock[] {
	if (requiresAuthenticationToOrder(product) && !ctx.employee && !isAuthenticated(user)) {
		return [{ code: 'LOGIN_REQUIRED' }];
	}

	const found: SaleLock[] = [];

	// A visitor who is not signed in is matched on the address they type at checkout, the list
	// alone not asking them to sign in. Before checkout there is nothing to match them on.
	const signedIn = ctx.employee || isAuthenticated(user);
	if (product.whitelist && (signedIn || ctx.checkoutAddress !== undefined)) {
		const typed = signedIn || ctx.typedAddressWithheld ? undefined : ctx.checkoutAddress;
		const buyer: UserIdentifier | undefined = typed
			? { ...user, ...(typed.startsWith('npub') ? { npub: typed } : { email: typed }) }
			: user;
		// The counter has no say here: employees are let through by the list's own "allow every
		// employee", and a till standing in for a customer who is not on the list is not a case
		// the shop asked for.
		if (!matchesWhitelist(product.whitelist, buyer, ctx.activeSubscriptionProductIds)) {
			found.push({ code: 'NOT_WHITELISTED' });
		}
	}

	// What this person is asking for: what already sits in their cart, plus what they are adding.
	const wanted = ctx.quantityInCart + ctx.extraQuantity;

	const max = maxQuantityPerUser(product);
	if (max !== undefined && !ctx.capWaivedForSeller) {
		const taken =
			product.type === 'subscription'
				? subscriptionUnitsHeld(product, ctx.subscriptions, ctx.pendingSubscriptionOrderIds)
				: ctx.takenByProductId.get(product._id) ?? 0;

		// The cart counts. Leaving it out let a cart already sitting on the cap look allowed, and
		// the page then blamed the stock for a refusal that had nothing to do with it.
		if (taken + wanted > max) {
			found.push({ code: 'MAX_PER_USER', params: { max } });
		}
	}

	// Rules that predate the sale locks, answered here so there is one list of reasons and one
	// way of being told, whoever the customer is and whichever rule bites first.
	found.push(...orderLimitLocks(product, wanted, ctx.available));

	return found;
}

/**
 * Stock and the per-order cap, the two rules every product carries, locked or not. This is
 * their only implementation: the evaluator, the cart and order creation all come through it.
 *
 * Nothing left to reserve is its own answer. Wanting more than is left is not: the cap the
 * customer runs into is whichever of stock and per-order limit is lower, reported as
 * MAX_PER_ORDER carrying that figure.
 *
 * @param available Units still sellable, from `resolveAvailableAmounts`. Undefined when the
 * product has no stock.
 */
export function orderLimitLocks(
	product: Pick<ProductWithSaleLocks, 'maxQuantityPerOrder'>,
	wanted: number,
	available: number | undefined
): SaleLock[] {
	if (available !== undefined && available <= 0) {
		return [{ code: 'OUT_OF_STOCK' }];
	}

	const maxPerOrder = Math.min(
		product.maxQuantityPerOrder || DEFAULT_MAX_QUANTITY_PER_ORDER,
		available ?? Infinity
	);
	return wanted > maxPerOrder ? [{ code: 'MAX_PER_ORDER', params: { max: maxPerOrder } }] : [];
}

function subscriptionUnitsHeld(
	product: ProductWithSaleLocks,
	subscriptions: PaidSubscription[],
	pendingSubscriptionOrderIds: Set<string>
): number {
	const held = subscriptions.find((subscription) => subscription.productId === product._id);
	if (held && subscriptionOccupiesSlot(held, product)) {
		return 1;
	}
	return pendingSubscriptionOrderIds.has(product._id) ? 1 : 0;
}

/**
 * Flags each product a listing must not offer straight to the cart — CMS product widgets, tag
 * widgets, search lists. The queries are made once for the whole page, and not at all when no
 * product on it carries a lock.
 */
export async function annotateProductsWithSaleLocks<T extends ProductWithSaleLocks>(
	products: T[],
	user: UserIdentifier | undefined
): Promise<Array<T & { saleLocked: boolean }>> {
	if (!products.some(hasSaleLocks)) {
		return products.map((product) => ({ ...product, saleLocked: false }));
	}

	// A listing CTA adds one unit: asking for none would leave a customer sitting exactly on
	// their cap with a live "Add to cart" that the cart then refuses.
	const locks = await evaluateSaleLocks(products, user, {
		extraQuantityByProductId: Object.fromEntries(products.map((product) => [product._id, 1]))
	});
	return products.map((product) => ({ ...product, saleLocked: locks.has(product._id) }));
}

/**
 * Units of a product this person may still take, or undefined when it is uncapped.
 *
 * The quantity picker asks for this: offering a number the cart is bound to refuse turns a
 * plain limit into a broken button.
 */
export async function remainingForUser(
	product: ProductWithSaleLocks,
	user: UserIdentifier | undefined,
	session?: ClientSession
): Promise<number | undefined> {
	const max = maxQuantityPerUser(product);
	if (max === undefined || !user || (isPosSeller(user) && product.posOverridesMaxQuantityPerUser)) {
		return undefined;
	}

	return Math.max(max - (await quantityTakenByUser(product, user, session)), 0);
}

/**
 * Units of a product this person already holds or is in the middle of paying for.
 *
 * A subscription is not counted in orders: a renewal is an order, and counting those would
 * close it for good at the first one. It is held, or it is not — the same criterion order
 * creation applies.
 */
async function quantityTakenByUser(
	product: ProductWithSaleLocks,
	user: UserIdentifier,
	session?: ClientSession
): Promise<number> {
	if (product.type === 'subscription') {
		const [held, pending] = await Promise.all([
			collections.paidSubscriptions.findOne(
				{ ...userQuery(user), productId: product._id, paidUntil: { $gt: new Date() } },
				{ session }
			),
			collections.orders.countDocuments(
				{ ...userQuery(user), 'items.product._id': product._id, status: 'pending' },
				{ limit: 1, session }
			)
		]);
		if (held && subscriptionOccupiesSlot(held, product)) {
			return MAX_QUANTITY_PER_USER_FOR_SUBSCRIPTION;
		}
		return pending ? MAX_QUANTITY_PER_USER_FOR_SUBSCRIPTION : 0;
	}

	const [row] = await collections.orders
		.aggregate<{ total: number }>(
			[
				{
					$match: {
						...userQuery(user),
						'items.product._id': product._id,
						status: { $in: ['pending', 'paid'] }
					}
				},
				{ $unwind: '$items' },
				{ $match: { 'items.product._id': product._id } },
				{ $group: { _id: null, total: { $sum: '$items.quantity' } } }
			],
			{ session }
		)
		.toArray();

	return row?.total ?? 0;
}
