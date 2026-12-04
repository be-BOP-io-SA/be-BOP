import { isAlpha2CountryCode, type CountryAlpha2 } from '$lib/types/Country';
import type { Discount, DiscountChannel, ProductCombination } from '$lib/types/Discount';
import type { Product } from '$lib/types/Product';
import type { UserIdentifier } from '$lib/types/UserIdentifier';
import { error } from '@sveltejs/kit';
import { ALL_PAYMENT_METHODS, type PaymentMethod } from './payment-methods';
import { collections } from './database';
import { employeeFromLocals, logAccountingEvent } from './accounting-log';
import type { ClientSession, ObjectId } from 'mongodb';
import { userQuery } from './user';
import { runtimeConfig } from './runtime-config';

const ALL_DISCOUNT_CHANNELS: readonly DiscountChannel[] = [
	'web',
	'web-pos',
	'pos-touch',
	'nostr-bot'
];

export interface DiscountContext {
	userSubscriptionIds: string[];
	promoCode?: string;
	channel?: DiscountChannel;
	paymentMethod?: PaymentMethod;
	deliveryCountry?: CountryAlpha2;
	billingCountry?: CountryAlpha2;
	userContactAddresses: string[];
	/**
	 * The contact address typed at checkout. It counts for a visitor who is not signed in only:
	 * a signed-in customer is matched on the addresses they signed in with.
	 */
	checkoutAddress?: string;
	cartItems: Array<{ productId: string; quantity: number; tagIds?: string[] }>;
	isLoggedIn: boolean;
	/**
	 * Units each discount capped per account already gave this account, from
	 * {@link discountUnitsTakenBy}. Missing means none, as at a till.
	 */
	discountUnitsTaken?: DiscountUnitsTaken;
}

/** Units already sold at a capped discount's price, by `discountUnitsKey(discountId, productId)` */
export type DiscountUnitsTaken = Map<string, number>;

function discountUnitsKey(discountId: string, productId: string): string {
	return `${discountId}|${productId}`;
}

/**
 * A till sells under the seller's account: the orders it holds are other customers'. A discount
 * capped per account therefore counts the order being rung up alone there.
 */
function isTillChannel(channel?: DiscountChannel): boolean {
	return channel === 'web-pos' || channel === 'pos-touch';
}

/**
 * Fetch all currently active percentage discounts (filtered by date in Mongo).
 * freeProducts discounts stay subscription-only (Q4) and are NOT included.
 */
export async function getActivePercentageDiscounts(): Promise<Discount[]> {
	const now = new Date();
	return collections.discounts
		.find({
			beginsAt: { $lte: now },
			mode: 'percentage',
			$or: [{ endsAt: { $gt: now } }, { endsAt: null }]
		})
		.toArray();
}

/**
 * Evaluate whether a discount's AND-conditions match the given context.
 * Each non-empty condition must pass. Empty/undefined = "true" (no filter).
 */
export function evaluateDiscountConditions(discount: Discount, ctx: DiscountContext): boolean {
	if (discount.subscriptionIds?.length) {
		const hasActiveSubscription = discount.subscriptionIds.some((id) =>
			ctx.userSubscriptionIds.includes(id)
		);
		// Buying the subscription right now counts, when the shop allows it: otherwise a new
		// customer has to order the membership, come back logged in, and order again (#2718).
		const isSubscribingNow =
			!!discount.acceptSubscriptionInCart &&
			discount.subscriptionIds.some((id) => ctx.cartItems.some((item) => item.productId === id));

		if (!hasActiveSubscription && !isSubscribingNow) {
			return false;
		}
	}

	if (discount.promoCode && discount.promoCode.toLowerCase() !== ctx.promoCode?.toLowerCase()) {
		return false;
	}

	// A cap per account needs an account to count against: a visitor who is not signed in would get
	// the discount again with every new browser session.
	if (discount.maxQuantityPerAccount && !ctx.isLoggedIn && !isTillChannel(ctx.channel)) {
		return false;
	}

	if (discount.channels?.length && ctx.channel && !discount.channels.includes(ctx.channel)) {
		return false;
	}

	if (discount.paymentMethods?.length) {
		if (!ctx.paymentMethod || !discount.paymentMethods.includes(ctx.paymentMethod)) {
			return false;
		}
	}

	// Delivery and billing country are independent AND-conditions
	if (discount.deliveryCountry && discount.deliveryCountry !== ctx.deliveryCountry) {
		return false;
	}
	if (discount.billingCountry && discount.billingCountry !== ctx.billingCountry) {
		return false;
	}

	if (discount.contactAddresses?.length) {
		// A list of addresses does not ask to sign in: a visitor who is not signed in is matched
		// on the address they type at checkout.
		const normalizedRequired = discount.contactAddresses.map((a) => a.toLowerCase());
		const normalizedUser = ctx.userContactAddresses.map((a) => a.toLowerCase());
		const typed =
			!ctx.isLoggedIn && ctx.checkoutAddress ? [ctx.checkoutAddress.trim().toLowerCase()] : [];
		const matchesAddress = normalizedRequired.some((addr) => {
			// Wildcard `npub*` matches any Nostr-authenticated user, so a typed npub does not count.
			// Reject lookalikes such as `npubcool@gmail.com` (no `npub1` prefix)
			// or `npub1xyz@example.com` (contains `@`).
			if (addr === 'npub*') {
				return (
					ctx.isLoggedIn && normalizedUser.some((u) => u.startsWith('npub1') && !u.includes('@'))
				);
			}
			return normalizedUser.includes(addr) || typed.includes(addr);
		});
		if (!matchesAddress) {
			return false;
		}
	}

	if (discount.productCombinations?.length) {
		const hasMatchingCombo = discount.productCombinations.some((combo) =>
			combo.products.every((req) => {
				const cartItem = ctx.cartItems.find((i) => i.productId === req.productId);
				return cartItem && cartItem.quantity >= req.quantity;
			})
		);
		if (!hasMatchingCombo) {
			return false;
		}
	}

	return true;
}

interface SelectBestItem {
	product: Pick<Product, '_id' | 'price' | 'tagIds' | 'type' | 'free' | 'payWhatYouWant'>;
	quantity: number;
	customPrice?: { amount: number };
}

type PercentageDiscount = Discount & { mode: 'percentage' };

interface DiscountSavings {
	discount: PercentageDiscount;
	discountByProduct: Map<string, number>;
	/** Units of each product sold at the discount's price, for a discount capped per account */
	discountedUnitsByProduct: Map<string, number>;
	totalSaved: number;
}

export type DiscountTargetProduct = Pick<
	Product,
	'_id' | 'tagIds' | 'type' | 'free' | 'payWhatYouWant'
>;

/**
 * Free products, pay-what-you-want products and subscriptions are never reached by a discount
 * on the whole catalog or on a tag, as the admin form says. The product list a discount picks
 * from already leaves them out, so they can never be discounted at all.
 */
export function isExcludedFromCatalogDiscounts(
	product: Pick<Product, 'type' | 'free' | 'payWhatYouWant'>
): boolean {
	return product.type === 'subscription' || !!product.free || !!product.payWhatYouWant;
}

/**
 * True if the discount targets a given product — either via wholeCatalog,
 * an explicit productIds entry, or any of the requiredTagIds matching the
 * product's tags. Single source of truth for application-side eligibility
 * (the equivalent Mongo $or in fetchApplicableDiscount must stay in sync).
 */
export function discountTargetsProduct(
	discount: Pick<Discount, 'wholeCatalog' | 'productIds' | 'requiredTagIds'>,
	product: DiscountTargetProduct
): boolean {
	if (discount.productIds.includes(product._id)) {
		return true;
	}
	if (isExcludedFromCatalogDiscounts(product)) {
		return false;
	}
	if (discount.wholeCatalog) {
		return true;
	}
	return discount.requiredTagIds?.some((t) => product.tagIds?.includes(t)) ?? false;
}

/** Compute savings for one discount applied to all eligible items in the cart */
function computeDiscountSavings(
	discount: PercentageDiscount,
	items: SelectBestItem[],
	discountUnitsTaken?: DiscountUnitsTaken
): DiscountSavings {
	const eligibleItems = items.filter(
		(item) =>
			// A discount brought by a subscription never discounts that subscription itself, whether
			// it is already held or bought in the same order.
			!discount.subscriptionIds?.includes(item.product._id) &&
			discountTargetsProduct(discount, item.product)
	);

	const discountByProduct = new Map<string, number>();
	const discountedUnitsByProduct = new Map<string, number>();
	const cap = discount.maxQuantityPerAccount;
	for (const productId of new Set(eligibleItems.map((item) => item.product._id))) {
		if (!cap) {
			discountByProduct.set(productId, discount.percentage);
			continue;
		}
		const quantity = eligibleItems
			.filter((item) => item.product._id === productId)
			.reduce((sum, item) => sum + item.quantity, 0);
		const left = cap - (discountUnitsTaken?.get(discountUnitsKey(discount._id, productId)) ?? 0);
		const units = Math.max(Math.min(quantity, left), 0);
		if (!units) {
			continue;
		}
		// Every price computation applies one percentage to a whole line: spread over the line, the
		// discount on the capped units comes to the same total. 20% on 1 unit out of 5 is 4%.
		discountByProduct.set(productId, (discount.percentage * units) / quantity);
		discountedUnitsByProduct.set(productId, units);
	}

	const totalSaved = eligibleItems.reduce((sum, item) => {
		const basePrice = (item.customPrice?.amount ?? item.product.price.amount) * item.quantity;
		return sum + basePrice * ((discountByProduct.get(item.product._id) ?? 0) / 100);
	}, 0);

	return { discount, discountByProduct, discountedUnitsByProduct, totalSaved };
}

interface SelectedDiscounts {
	/** The discount saving the most */
	discount: Discount;
	/** Every discount reaching at least one product: several when a cumulative combination wins */
	discounts: Discount[];
	discountByProduct: Map<string, number>;
	/** Which discount gives each product its percentage */
	discountIdByProduct: Map<string, string>;
	/** Units sold at the discount's price, on products whose discount is capped per account */
	discountedUnitsByProduct: Map<string, number>;
}

/**
 * Among all applicable discounts, pick the one with highest total savings across the entire
 * order, or a combination of cumulative discounts if it saves more. Returns null if no discount
 * applies.
 *
 * Discounts of a same combination apply together, each on its own products. On a product two of
 * them reach, they do not add up: the biggest one is kept, -30% and not -50% for -20% and -30%.
 */
export function selectBestDiscount(
	discounts: Discount[],
	items: SelectBestItem[],
	context: DiscountContext,
	cumulativeCombinations: string[][] = runtimeConfig.cumulativeDiscountCombinations
): SelectedDiscounts | null {
	const applicable = discounts
		.filter(
			(d): d is PercentageDiscount =>
				d.mode === 'percentage' && evaluateDiscountConditions(d, context)
		)
		.map((d) => computeDiscountSavings(d, items, context.discountUnitsTaken))
		.filter((result) => result.totalSaved > 0);

	const savedBy = (discountByProduct: Map<string, number>) =>
		items.reduce((sum, item) => {
			const basePrice = (item.customPrice?.amount ?? item.product.price.amount) * item.quantity;
			return sum + basePrice * ((discountByProduct.get(item.product._id) ?? 0) / 100);
		}, 0);

	const candidates = [
		...applicable.map((result) => ({ members: [result], totalSaved: result.totalSaved })),
		...cumulativeCombinations
			.map((combination) =>
				applicable.filter((result) => combination.includes(result.discount._id))
			)
			.filter((members) => members.length > 1)
			.map((members) => ({
				members,
				totalSaved: savedBy(biggestPerProduct(members).discountByProduct)
			}))
	];
	const best = candidates.reduce<(typeof candidates)[number] | null>(
		(currentBest, candidate) =>
			!currentBest || candidate.totalSaved > currentBest.totalSaved ? candidate : currentBest,
		null
	);
	if (!best) {
		return null;
	}

	const { discountByProduct, discountIdByProduct, discountedUnitsByProduct } = biggestPerProduct(
		best.members
	);
	const members = best.members
		.filter((result) => [...discountIdByProduct.values()].includes(result.discount._id))
		.sort((a, b) => b.totalSaved - a.totalSaved);
	return {
		discount: members[0].discount,
		discounts: members.map((result) => result.discount),
		discountByProduct,
		discountIdByProduct,
		discountedUnitsByProduct
	};
}

/** On each product, the biggest percentage among the given discounts, and which one it is */
function biggestPerProduct(results: DiscountSavings[]) {
	const discountByProduct = new Map<string, number>();
	const discountIdByProduct = new Map<string, string>();
	const discountedUnitsByProduct = new Map<string, number>();
	for (const result of results) {
		for (const [productId, percentage] of result.discountByProduct) {
			if (percentage > (discountByProduct.get(productId) ?? 0)) {
				discountByProduct.set(productId, percentage);
				discountIdByProduct.set(productId, result.discount._id);
				const units = result.discountedUnitsByProduct.get(productId);
				if (units) {
					discountedUnitsByProduct.set(productId, units);
				} else {
					discountedUnitsByProduct.delete(productId);
				}
			}
		}
	}
	return { discountByProduct, discountIdByProduct, discountedUnitsByProduct };
}

/**
 * Units of each product this account already bought at the price of a discount capped per
 * account, in orders paid or being paid. The account is matched on everything it signs in with:
 * e-mail and secondary e-mails, npub, SSO, employee account and browser session.
 *
 * Nothing is counted at a till, which sells under the seller's account, nor for a visitor who is
 * not signed in, who does not get a capped discount.
 */
export async function discountUnitsTakenBy(
	user: UserIdentifier,
	discounts: Discount[],
	channel?: DiscountChannel,
	session?: ClientSession
): Promise<DiscountUnitsTaken> {
	const cappedIds = discounts.filter((d) => d.maxQuantityPerAccount).map((d) => d._id);
	if (!cappedIds.length || isTillChannel(channel) || !isAuthenticated(user)) {
		return new Map();
	}

	const rows = await collections.orders
		.aggregate<{ _id: { discountId: string; productId: string }; quantity: number }>(
			[
				{
					$match: {
						...userQuery(user),
						status: { $in: ['pending', 'paid'] },
						'items.cappedDiscount._id': { $in: cappedIds }
					}
				},
				{ $unwind: '$items' },
				{ $match: { 'items.cappedDiscount._id': { $in: cappedIds } } },
				{
					$group: {
						_id: { discountId: '$items.cappedDiscount._id', productId: '$items.product._id' },
						quantity: { $sum: '$items.cappedDiscount.quantity' }
					}
				}
			],
			{ session }
		)
		.toArray();

	return new Map(
		rows.map((row) => [discountUnitsKey(row._id.discountId, row._id.productId), row.quantity])
	);
}

/**
 * Shares the units a capped discount gives each product among the lines carrying it, first line
 * first, so the order records exactly what the cap will count next time.
 */
export function cappedDiscountPerLine(
	best: Pick<SelectedDiscounts, 'discountIdByProduct' | 'discountedUnitsByProduct'> | null,
	lines: Array<{ productId: string; quantity: number }>
): Array<{ _id: string; quantity: number } | undefined> {
	const left = new Map<string, number>(best?.discountedUnitsByProduct);
	return lines.map((line) => {
		const units = Math.min(line.quantity, left.get(line.productId) ?? 0);
		const discountId = best?.discountIdByProduct.get(line.productId);
		if (!units || !discountId) {
			return undefined;
		}
		left.set(line.productId, (left.get(line.productId) ?? 0) - units);
		return { _id: discountId, quantity: units };
	});
}

/**
 * Determine the web sales channel for a user (web vs web-pos).
 * /pos/touch and nostr-bot routes pass their channel literal directly.
 */
export function webChannelForUser(hasPosOptions?: boolean): DiscountChannel {
	return hasPosOptions ? 'web-pos' : 'web';
}

/** Check if a string looks like an email (for treating login-as-email) */
function looksLikeEmail(s?: string): boolean {
	return !!s && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s);
}

/** Mongo filter for active percentage discounts within their date window */
function activePercentageDiscountFilter(now: Date) {
	return {
		beginsAt: { $lte: now },
		mode: 'percentage' as const,
		$or: [{ endsAt: { $gt: now } }, { endsAt: null }]
	};
}

/**
 * Find an active percentage discount matching the given promo code (case-insensitive).
 * Returns null if no match.
 */
export async function findActivePromoDiscount(promoCode: string): Promise<Discount | null> {
	return collections.discounts.findOne(
		{
			...activePercentageDiscountFilter(new Date()),
			promoCode
		},
		{ collation: { locale: 'en', strength: 2 } }
	);
}

/** True if there is at least one active percentage discount with a non-empty promo code */
export async function hasAnyActivePromoDiscount(): Promise<boolean> {
	const count = await collections.discounts.countDocuments(
		{
			...activePercentageDiscountFilter(new Date()),
			promoCode: { $exists: true, $ne: '' }
		},
		{ limit: 1 }
	);
	return count > 0;
}

export interface DiscountConditionFields {
	promoCode?: string;
	channels?: DiscountChannel[];
	paymentMethods?: PaymentMethod[];
	deliveryCountry?: CountryAlpha2;
	billingCountry?: CountryAlpha2;
	contactAddresses?: string[];
	requiredTagIds?: string[];
	productCombinations?: ProductCombination[];
	maxQuantityPerAccount?: number;
	showBadge: boolean;
	showExpirationBanner: boolean;
}

/** Parse product combinations from formData ("combinations[i][j][productId|quantity]") */
export function parseProductCombinations(formData: FormData): ProductCombination[] {
	// Parsing sparse nested form fields is naturally imperative
	const raw: ProductCombination[] = [];
	for (const [key, value] of formData.entries()) {
		const match = key.match(/^combinations\[(\d+)]\[(\d+)]\[(productId|quantity)]$/);
		if (!match) {
			continue;
		}
		const comboIndex = Number(match[1]);
		const productIndex = Number(match[2]);
		const field = match[3];
		if (!raw[comboIndex]) {
			raw[comboIndex] = { products: [] };
		}
		if (!raw[comboIndex].products[productIndex]) {
			raw[comboIndex].products[productIndex] = { productId: '', quantity: 1 };
		}
		if (field === 'productId') {
			raw[comboIndex].products[productIndex].productId = String(value);
		} else {
			raw[comboIndex].products[productIndex].quantity = Number(value);
		}
	}
	return raw
		.filter((c) => c?.products?.length)
		.map((c) => ({ products: c.products.filter((p) => p?.productId) }))
		.filter((c) => c.products.length);
}

/**
 * Parse all discount condition fields from a discount admin form.
 * Throws 400 on invalid country/channel/paymentMethod values.
 */
export function parseDiscountConditionFields(formData: FormData): DiscountConditionFields {
	const promoCode = String(formData.get('promoCode') ?? '').trim() || undefined;

	const channelsRaw = formData.getAll('channels').map(String).filter(Boolean);
	const invalidChannel = channelsRaw.find(
		(c) => !ALL_DISCOUNT_CHANNELS.includes(c as DiscountChannel)
	);
	if (invalidChannel) {
		throw error(400, `Invalid discount channel: ${invalidChannel}`);
	}
	const channels = channelsRaw.length ? (channelsRaw as DiscountChannel[]) : undefined;

	const paymentMethodsRaw = formData.getAll('paymentMethods').map(String).filter(Boolean);
	const invalidPaymentMethod = paymentMethodsRaw.find(
		(pm) => !ALL_PAYMENT_METHODS.includes(pm as PaymentMethod)
	);
	if (invalidPaymentMethod) {
		throw error(400, `Invalid payment method: ${invalidPaymentMethod}`);
	}
	const paymentMethods = paymentMethodsRaw.length
		? (paymentMethodsRaw as PaymentMethod[])
		: undefined;

	const parseOptionalCountry = (field: string, label: string): CountryAlpha2 | undefined => {
		const raw = String(formData.get(field) ?? '');
		if (!raw || raw === 'none') {
			return undefined;
		}
		if (!isAlpha2CountryCode(raw)) {
			throw error(400, `Invalid ${label} country: ${raw}`);
		}
		return raw;
	};
	const deliveryCountry = parseOptionalCountry('deliveryCountry', 'delivery');
	const billingCountry = parseOptionalCountry('billingCountry', 'billing');

	const contactAddressesRaw = String(formData.get('contactAddresses') ?? '')
		.split('\n')
		.map((s) => s.trim())
		.filter(Boolean);
	const contactAddresses = contactAddressesRaw.length ? contactAddressesRaw : undefined;

	const requiredTagIdsRaw = JSON.parse(String(formData.get('requiredTagIds') ?? '[]')) as Array<{
		value: string;
	}>;
	const requiredTagIds = requiredTagIdsRaw.map((x) => x.value);

	const productCombinations = parseProductCombinations(formData);

	let maxQuantityPerAccount: number | undefined;
	if (formData.get('restrictQuantityPerAccount') === 'on') {
		maxQuantityPerAccount = Number(formData.get('maxQuantityPerAccount'));
		if (!Number.isInteger(maxQuantityPerAccount) || maxQuantityPerAccount < 1) {
			throw error(400, 'The maximum quantity per account must be a whole number of at least 1');
		}
	}

	return {
		...(promoCode && { promoCode }),
		...(channels && { channels }),
		...(paymentMethods && { paymentMethods }),
		...(deliveryCountry && { deliveryCountry }),
		...(billingCountry && { billingCountry }),
		...(contactAddresses && { contactAddresses }),
		...(requiredTagIds.length && { requiredTagIds }),
		...(productCombinations.length && { productCombinations }),
		...(maxQuantityPerAccount && { maxQuantityPerAccount }),
		showBadge: formData.get('showBadge') === 'on',
		showExpirationBanner: formData.get('showExpirationBanner') === 'on'
	};
}

/**
 * True if the user has any form of authenticated identity (not just a form field).
 * Covers: admin/POS users (userId), magic-link email sessions, Nostr sessions, SSO.
 */
export function isAuthenticated(user?: UserIdentifier | null): boolean {
	if (!user) {
		return false;
	}
	return !!(user.userId || user.email || user.npub || user.ssoIds?.length);
}

/** Collect all contact addresses (email, npub, phone) for a user identifier */
export function collectUserAddresses(user?: UserIdentifier | null): string[] {
	if (!user) {
		return [];
	}
	const loginAsEmail = looksLikeEmail(user.userLogin) ? user.userLogin : undefined;
	return [
		...(user.email ? [user.email] : []),
		...(user.secondaryEmails ?? []),
		...(user.npub ? [user.npub] : []),
		// Login can be an email for POS users
		...(loginAsEmail ? [loginAsEmail] : []),
		...(user.userRecoveryEmail ? [user.userRecoveryEmail] : [])
	];
}

/**
 * A "public 0-criteria" percentage discount applies to everyone with no targeting
 * conditions, so per issue #2504 it counts as a nominal change of the public price
 * (indistinguishable from editing the base price in the product price calendar).
 */
export function isPublicZeroCriteriaDiscount(
	d: Discount
): d is Extract<Discount, { mode: 'percentage' }> {
	if (d.mode !== 'percentage') {
		return false;
	}
	// Must actually target products (whole catalog or an explicit list).
	if (!d.wholeCatalog && !d.productIds?.length) {
		return false;
	}
	return (
		!d.subscriptionIds?.length &&
		!d.promoCode &&
		!d.channels?.length &&
		!d.paymentMethods?.length &&
		!d.deliveryCountry &&
		!d.billingCountry &&
		!d.contactAddresses?.length &&
		!d.requiredTagIds?.length &&
		!d.productCombinations?.length &&
		// Capped, the discount is not the price everyone pays.
		!d.maxQuantityPerAccount
	);
}

/** Snapshot stored in the accounting log to reconstruct the public price timeline. */
export function publicDiscountPriceSnapshot(d: Extract<Discount, { mode: 'percentage' }>) {
	return {
		percentage: d.percentage,
		beginsAt: d.beginsAt,
		endsAt: d.endsAt,
		wholeCatalog: d.wholeCatalog,
		productIds: d.productIds ?? []
	};
}

/**
 * Append an immutable accounting event whenever a public 0-criteria discount is
 * created/edited/deleted (issue #2504). No-op unless the before or after state
 * qualifies, so ordinary targeted discounts never touch the price calendar.
 */
export async function logPublicDiscountPriceChange(
	before: Discount | null,
	after: Discount | null,
	locals: { user?: { _id: ObjectId; alias?: string } },
	session?: ClientSession
): Promise<void> {
	const beforeSnap =
		before && isPublicZeroCriteriaDiscount(before) ? publicDiscountPriceSnapshot(before) : null;
	const afterSnap =
		after && isPublicZeroCriteriaDiscount(after) ? publicDiscountPriceSnapshot(after) : null;
	const source = after ?? before;
	if ((!beforeSnap && !afterSnap) || !source) {
		return;
	}
	const discountId = source._id;
	await logAccountingEvent(
		{
			eventType: 'discountPublicPriceChange',
			objectType: 'discount',
			objectId: discountId,
			before: beforeSnap,
			after: afterSnap,
			...employeeFromLocals(locals)
		},
		session
	);
}
