import { ObjectId } from 'mongodb';
import { beforeEach, describe, expect, it } from 'vitest';
import { cleanDb } from '$lib/server/test-utils';
import { collections } from '$lib/server/database';
import { runtimeConfig } from '$lib/server/runtime-config';
import { TEST_DIGITAL_PRODUCT } from '$lib/server/seed/product';
import type { AuthenticatedApiKey } from '$lib/types/ApiV1';
import type { Product } from '$lib/types/Product';
import { loadCatalogVatRates } from '../catalog/vat';
import { amountToMinor } from './money';
import { writeBatch } from './writeBatch';

const apiKey: AuthenticatedApiKey = {
	_id: new ObjectId(),
	name: 'till',
	scopes: ['orders:write'],
	keyPrefix: 'bebop_ak_test_vatkey001'
};

async function writeOrder(externalOrderId: string) {
	const result = await writeBatch({
		apiKey,
		orders: [
			{
				externalOrderId,
				currency: 'EUR',
				items: [{ productId: TEST_DIGITAL_PRODUCT._id, quantity: 1 }],
				payment: {
					method: 'point-of-sale',
					status: 'pending',
					amountMinor: amountToMinor(TEST_DIGITAL_PRODUCT.price.amount, 'EUR'),
					currency: 'EUR'
				}
			}
		]
	});
	const order = await collections.orders.findOne({ externalOrderId });
	if (!order) {
		throw new Error(`no order written: ${JSON.stringify(result)}`);
	}
	return order;
}

describe('an order written through the API, for the VAT of the shop', () => {
	beforeEach(async () => {
		await cleanDb();
		await collections.products.insertOne({ ...TEST_DIGITAL_PRODUCT });
		apiKey._id = new ObjectId();
		runtimeConfig.mainCurrency = 'EUR';
		runtimeConfig.vatCountry = 'CH';
		runtimeConfig.vatSingleCountry = true;
	});

	it('is billed the rate the catalog publishes in a shop that charges VAT', async () => {
		runtimeConfig.vatExempted = false;
		const published = (await loadCatalogVatRates([TEST_DIGITAL_PRODUCT as Product])).get(
			TEST_DIGITAL_PRODUCT._id
		);

		const order = await writeOrder('vat-charged');

		expect(published).toBe(8.1);
		expect(order.items[0].vatRate).toBe(published);
		expect(order.vat?.map((line) => line.rate)).toEqual([8.1]);
	});

	it('is billed no VAT in a shop with "Disable VAT", as the catalog publishes', async () => {
		runtimeConfig.vatExempted = true;
		const published = (await loadCatalogVatRates([TEST_DIGITAL_PRODUCT as Product])).get(
			TEST_DIGITAL_PRODUCT._id
		);

		const order = await writeOrder('vat-disabled');

		expect(published).toBe(0);
		expect(order.items[0].vatRate).toBe(0);
		expect(order.vat ?? []).toEqual([]);
		expect(order.currencySnapshot.main.vat ?? []).toEqual([]);
	});

	it('is not discounted by the automatic discounts of the shop, which the till has already applied', async () => {
		runtimeConfig.vatExempted = true;
		await collections.discounts.insertOne({
			_id: crypto.randomUUID(),
			name: 'everything 50%',
			productIds: [],
			wholeCatalog: true,
			percentage: 50,
			mode: 'percentage',
			beginsAt: new Date(Date.now() - 86_400_000),
			endsAt: new Date(Date.now() + 86_400_000),
			createdAt: new Date(),
			updatedAt: new Date()
		});

		const order = await writeOrder('no-auto-discount');

		expect(order.items[0].discountPercentage ?? null).toBeNull();
		expect(order.notes?.some((note) => note.content.startsWith('Discount applied'))).toBe(false);
		expect(order.currencySnapshot.main.totalPrice.amount).toBe(TEST_DIGITAL_PRODUCT.price.amount);
	});
});
