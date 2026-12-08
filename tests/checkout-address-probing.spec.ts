import { expect, test, type Page } from './client-ip.js';
import { MongoClient } from 'mongodb';

// Same database as the web server started by playwright.config.ts.
const E2E_DB = 'bebop-e2e';
const PRODUCT_ID = 'e2e-checkout-address-probing';
const DISCOUNT_ID = 'e2e-checkout-address-probing';
const LISTED = 'listed@example.com';
const METHOD = { id: 'e2e-voucher', label: 'E2E voucher', instructions: '' };
const CONFIG_KEYS = ['contactModes', 'contactModesForceOption', 'customPaymentMethods'];

// What the debounce of the page waits before asking, with room to show nothing was asked.
const LONGER_THAN_THE_PAGE_WAITS = 1500;

async function withDb<T>(run: (db: ReturnType<MongoClient['db']>) => Promise<T>): Promise<T> {
	const client = await MongoClient.connect(process.env.MONGODB_URL || 'mongodb://127.0.0.1:27017');
	try {
		return await run(client.db(E2E_DB));
	} finally {
		await client.close();
	}
}

let savedConfig: Array<{ _id: string; data: unknown }> = [];

test.beforeAll(async () => {
	await withDb(async (db) => {
		const config = db.collection<{ _id: string; data: unknown }>('runtimeConfig');
		savedConfig = await config.find({ _id: { $in: CONFIG_KEYS } }).toArray();
		// An e-mail only field, and a payment method a visitor always has: the discounts are worked
		// out per payment method, so without one the checkout has nothing to show.
		for (const [_id, data] of [
			['contactModes', ['email']],
			['contactModesForceOption', true],
			['customPaymentMethods', [METHOD]]
		] as const) {
			await config.updateOne({ _id }, { $set: { data, updatedAt: new Date() } }, { upsert: true });
		}
		await db.collection('products').replaceOne(
			{ _id: PRODUCT_ID as never },
			{
				name: 'E2E checkout address probing',
				alias: [PRODUCT_ID],
				description: '',
				shortDescription: '',
				type: 'resource',
				price: { amount: 10, currency: 'EUR' },
				shipping: false,
				preorder: false,
				free: false,
				standalone: false,
				isTicket: false,
				displayShortDescription: false,
				payWhatYouWant: false,
				hideDiscountExpiration: false,
				actionSettings: {
					eShop: { visible: true, canBeAddedToBasket: true },
					retail: { visible: true, canBeAddedToBasket: true },
					googleShopping: { visible: true },
					nostr: { visible: true, canBeAddedToBasket: true }
				},
				createdAt: new Date(),
				updatedAt: new Date()
			},
			{ upsert: true }
		);
		await db.collection('discounts').replaceOne(
			{ _id: DISCOUNT_ID as never },
			{
				name: 'E2E listed customers',
				productIds: [PRODUCT_ID],
				contactAddresses: [LISTED],
				percentage: 20,
				mode: 'percentage',
				wholeCatalog: false,
				beginsAt: new Date(Date.now() - 86_400_000),
				endsAt: new Date(Date.now() + 86_400_000),
				createdAt: new Date(),
				updatedAt: new Date()
			},
			{ upsert: true }
		);
	});
});

test.afterAll(async () => {
	await withDb(async (db) => {
		const config = db.collection<{ _id: string; data: unknown }>('runtimeConfig');
		for (const key of CONFIG_KEYS) {
			const saved = savedConfig.find((item) => item._id === key);
			if (saved) {
				await config.replaceOne({ _id: key }, saved);
			} else {
				await config.deleteOne({ _id: key });
			}
		}
		await db.collection('products').deleteOne({ _id: PRODUCT_ID as never });
		await db.collection('discounts').deleteOne({ _id: DISCOUNT_ID as never });
	});
});

// A visitor, not the signed-in administrator.
test.use({ storageState: { cookies: [], origins: [] } });

async function openCheckout(page: Page) {
	await page.goto('/');
	const origin = new URL(page.url()).origin;
	const response = await page.request.post(`/product/${PRODUCT_ID}?/addToCart`, {
		form: { quantity: '1' },
		// SvelteKit 2 answers a form post that accepts anything as a fetch, with JSON instead of a redirect.
		headers: { origin, accept: 'text/html' },
		maxRedirects: 0
	});
	expect(response.status()).toBe(303);

	const field = page.getByLabel('Email', { exact: true });
	await expect(async () => {
		await page.goto('/checkout');
		await expect(field).toBeVisible({ timeout: 1000 });
	}).toPass();
	return field;
}

/** The requests the page makes to know the prices for a typed address. */
function countPriceRequests(page: Page) {
	const asked: string[] = [];
	page.on('request', (request) => {
		if (request.method() === 'POST' && new URL(request.url()).pathname === '/checkout/prices') {
			asked.push(request.postData() ?? '');
		}
	});
	return asked;
}

/** Types an address as a customer does and waits for the answer the page asks for it. */
async function typeAddress(page: Page, field: ReturnType<Page['getByLabel']>, address: string) {
	const answered = page.waitForResponse(
		(response) =>
			new URL(response.url()).pathname === '/checkout/prices' &&
			(response.request().postData() ?? '').includes(address)
	);
	await field.fill(address);
	await answered;
}

const discountBadge = (page: Page) => page.getByText('-20%', { exact: true });
const itemPrice = (page: Page) => page.locator('.text-2xl.truncate').first();
/** The price of the item as the page shows it, in the main currency of the shop. */
const priceShown = async (page: Page) =>
	Number(((await itemPrice(page).getAttribute('title')) ?? '').replaceAll(',', ''));

test('a visitor who types a listed address sees the discount reserved to it', async ({ page }) => {
	const field = await openCheckout(page);
	await expect(discountBadge(page)).toHaveCount(0);
	const fullPrice = await priceShown(page);

	await typeAddress(page, field, LISTED);

	await expect(discountBadge(page)).toBeVisible();
	// 20 % off, to the unit the page rounds to.
	expect(Math.abs((await priceShown(page)) - fullPrice * 0.8)).toBeLessThanOrEqual(1);
});

test('the prices are not asked for while an address is typed, and only once for each valid one', async ({
	page
}) => {
	const field = await openCheckout(page);
	const asked = countPriceRequests(page);

	// Typed one key at a time: neither a half-typed address nor a wrong one is sent.
	await field.type('jane@example.c', { delay: 60 });
	await page.waitForTimeout(LONGER_THAN_THE_PAGE_WAITS);
	expect(asked).toHaveLength(0);

	await typeAddress(page, field, 'jane@example.co');
	expect(asked).toHaveLength(1);

	// Going back to an address already asked about, through one that is not valid, asks nothing.
	await field.fill('jane@example.c');
	await field.fill('jane@example.co');
	await page.waitForTimeout(LONGER_THAN_THE_PAGE_WAITS);
	expect(asked).toHaveLength(1);

	// Another valid address replaces it.
	await typeAddress(page, field, 'john@example.com');
	expect(asked).toHaveLength(2);
});

test('after five different addresses, a sixth one, listed, no longer shows the discount', async ({
	page
}) => {
	const field = await openCheckout(page);

	for (const name of ['one', 'two', 'three', 'four', 'five']) {
		await typeAddress(page, field, `${name}@example.com`);
	}
	await typeAddress(page, field, LISTED);

	await expect(discountBadge(page)).toHaveCount(0);
	const priceOfTheListedOne = await itemPrice(page).innerText();

	// Listed or not, what comes back is the same, so the list cannot be read out.
	await typeAddress(page, field, 'six@example.com');
	await expect(discountBadge(page)).toHaveCount(0);
	await expect(itemPrice(page)).toHaveText(priceOfTheListedOne);
});
