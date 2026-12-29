import { expect, test, type Page } from './client-ip.js';
import { MongoClient } from 'mongodb';

// Same database as the web server started by playwright.config.ts.
const E2E_DB = 'bebop-e2e';
const SUBSCRIPTION_ID = 'e2e-phone-width-subscription';
const PERCENTAGE_DISCOUNT_ID = 'e2e-phone-width-percentage';
const FREE_PRODUCTS_DISCOUNT_ID = 'e2e-phone-width-free-products';
const DISCOUNT_IDS = [PERCENTAGE_DISCOUNT_ID, FREE_PRODUCTS_DISCOUNT_ID];

async function withDb<T>(run: (db: ReturnType<MongoClient['db']>) => Promise<T>): Promise<T> {
	const client = await MongoClient.connect(process.env.MONGODB_URL || 'mongodb://127.0.0.1:27017');
	try {
		return await run(client.db(E2E_DB));
	} finally {
		await client.close();
	}
}

async function removeDiscounts() {
	await withDb(async (db) => {
		await db.collection<{ _id: string }>('products').deleteOne({ _id: SUBSCRIPTION_ID });
		await db.collection<{ _id: string }>('discounts').deleteMany({ _id: { $in: DISCOUNT_IDS } });
	});
}

/** Two discounts that require a subscription, one of each mode. */
async function addDiscounts() {
	await removeDiscounts();
	await withDb(async (db) => {
		const dates = { createdAt: new Date(), updatedAt: new Date() };
		await db.collection<{ _id: string }>('products').insertOne({
			_id: SUBSCRIPTION_ID,
			name: 'Monthly subscription to the friends of the shop',
			alias: [SUBSCRIPTION_ID],
			description: '',
			shortDescription: '',
			type: 'subscription',
			price: { amount: 10, currency: 'EUR' },
			...dates
		} as { _id: string });
		const discount = {
			subscriptionIds: [SUBSCRIPTION_ID],
			productIds: [],
			wholeCatalog: true,
			beginsAt: new Date(),
			endsAt: null,
			...dates
		};
		await db.collection<{ _id: string; [field: string]: unknown }>('discounts').insertMany([
			{
				...discount,
				_id: PERCENTAGE_DISCOUNT_ID,
				name: 'Ten percent',
				mode: 'percentage',
				percentage: 10
			},
			{
				...discount,
				_id: FREE_PRODUCTS_DISCOUNT_ID,
				name: 'Free products',
				mode: 'freeProducts',
				quantityPerProduct: {}
			}
		]);
	});
}

/** How far the page can be scrolled sideways: anything above zero hides content off screen. */
function sidewaysScroll(page: Page) {
	return page.evaluate(
		() => document.documentElement.scrollWidth - document.documentElement.clientWidth
	);
}

/** How many pixels of the form's last field lie behind the action buttons. */
function overlapWithFields(page: Page) {
	return page.locator('input[formaction="?/delete"]').evaluate((button) => {
		const bar = button.parentElement as HTMLElement;
		const lastField = bar.previousElementSibling as HTMLElement;
		return Math.max(0, lastField.getBoundingClientRect().bottom - bar.getBoundingClientRect().top);
	});
}

test.beforeAll(addDiscounts);
test.afterAll(removeDiscounts);

for (const locale of ['en-US', 'fr-FR']) {
	test.describe(`on a phone, in ${locale}`, () => {
		test.use({ locale, viewport: { width: 390, height: 844 } });

		test('the general settings fit the screen', async ({ page }) => {
			await page.goto('/admin/config', { waitUntil: 'networkidle' });

			expect(await sidewaysScroll(page)).toBe(0);
		});

		test('the BTCPay settings fit the screen once their links show', async ({ page }) => {
			await page.goto('/admin/btcpay-server', { waitUntil: 'networkidle' });
			await page.locator('input[name="serverUrl"]').fill('https://btcpay.e2e.example');
			await page.locator('input[name="storeId"]').fill('e2e-store');
			await expect(page.locator('code')).toHaveCount(2);

			expect(await sidewaysScroll(page)).toBe(0);
		});

		for (const discountId of DISCOUNT_IDS) {
			test(`the edit page of ${discountId} fits the screen`, async ({ page }) => {
				await page.goto(`/admin/discount/${discountId}`, { waitUntil: 'networkidle' });

				expect(await sidewaysScroll(page)).toBe(0);
				expect(await overlapWithFields(page), 'the buttons cover the fields').toBe(0);
			});
		}
	});
}
