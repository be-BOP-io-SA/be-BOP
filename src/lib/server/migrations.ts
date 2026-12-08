import { ClientSession, ObjectId, type Filter } from 'mongodb';
import { collections, withTransaction } from './database';
import { marked } from 'marked';
import { env } from '$env/dynamic/private';
import type { Order, OrderPayment } from '$lib/types/Order';
import { Lock } from './lock';
import { ORIGIN } from '$lib/server/env-config';
import type { PosPaymentSubtype } from '$lib/types/PosPaymentSubtype';
import { CURRENCIES, FRACTION_DIGITS_PER_CURRENCY } from '$lib/types/Currency';
import type { SubscriptionDuration } from '$lib/types/SubscriptionDuration';
import type { PersonalInfo } from '$lib/types/PersonalInfo';
import {
	DEFAULT_CMS_PAGES,
	buildDefaultCmsPageFields,
	isUntouchedDefaultCmsPage
} from '$lib/server/defaultCmsPages';
import { isPublicZeroCriteriaDiscount, publicDiscountPriceSnapshot } from './discount';
import { defaultLanguageText } from './i18n-defaults';
import { languages, locales, type LanguageKey } from '$lib/translations';
import {
	LEGACY_CONSENT_OPTIN_IDS,
	type ConsentOptinTranslatableFields
} from '$lib/types/ConsentOptin';

// An upsert rather than find-then-insert: every instance seeds at start-up, and two starting
// together on an empty database would otherwise both insert and one would hit a duplicate key.
export async function ensureDefaultSearchlist(session?: ClientSession): Promise<void> {
	const now = new Date();
	await collections.searchlists.updateOne(
		{ _id: 'default' },
		{
			$setOnInsert: {
				name: 'default',
				displayWidgetName: false,
				hideSearchbar: true,
				prefillSearchterm: false,
				hideSearchterm: false,
				searchTargets: {
					title: true,
					shortDescription: true,
					longDescription: true,
					productTags: false,
					productVariation: false,
					productCustomCta: false,
					productCmsBefore: false,
					productCmsAfter: false
				},
				filters: {
					price: { enabled: false },
					stock: { enabled: false, defaultChecked: false },
					tags: { enabled: false, allowedTagIds: [] }
				},
				sort: {
					displayed: false,
					options: ['alphaAsc', 'alphaDesc', 'priceAsc', 'priceDesc', 'createdAsc', 'createdDesc'],
					default: 'alphaAsc'
				},
				view: { default: 'grid', hideToggle: true },
				pagination: { mode: 'loadMore', perPage: 12 },
				createdAt: now,
				updatedAt: now
			}
		},
		{ session, upsert: true }
	);
}

/**
 * The two opt-ins every shop offered before opt-ins became editable, seeded first in the list and
 * enabled. An upsert on a fixed id: run at every start, it creates them once and never recreates
 * one an employee deleted, since a deleted opt-in stays in the collection.
 */
export async function ensureDefaultConsentOptins(session?: ClientSession): Promise<void> {
	const legacy = [
		{ _id: LEGACY_CONSENT_OPTIN_IDS.seller, key: 'newsletter.allowSellerContact', sortOrder: 0 },
		{ _id: LEGACY_CONSENT_OPTIN_IDS.partner, key: 'newsletter.allowPartnerContact', sortOrder: 1 }
	];
	const now = new Date();
	for (const optin of legacy) {
		const translations: Partial<Record<LanguageKey, ConsentOptinTranslatableFields>> = {};
		// Every language gets its translation, English included: the label shown is then the one
		// written for that language, whatever the label an employee gives the opt-in.
		for (const locale of locales) {
			translations[locale] = { label: defaultLanguageText(locale, optin.key) };
		}
		await collections.consentOptins.updateOne(
			{ _id: optin._id },
			{
				$setOnInsert: {
					label: defaultLanguageText('en', optin.key),
					enabled: true,
					sortOrder: optin.sortOrder,
					translations,
					versions: [{ label: defaultLanguageText('en', optin.key), translations, savedAt: now }],
					createdAt: now,
					updatedAt: now
				}
			},
			{ session, upsert: true }
		);
	}
}

export async function ensureSearchSearchlist(session?: ClientSession): Promise<void> {
	const now = new Date();
	await collections.searchlists.updateOne(
		{ _id: 'search' },
		{
			$setOnInsert: {
				name: 'Recherche',
				displayWidgetName: false,
				hideSearchbar: false,
				prefillSearchterm: false,
				hideSearchterm: false,
				searchTargets: {
					title: true,
					shortDescription: true,
					longDescription: true,
					productTags: false,
					productVariation: false,
					productCustomCta: false,
					productCmsBefore: false,
					productCmsAfter: false
				},
				filters: {
					price: { enabled: true },
					stock: { enabled: true, defaultChecked: false },
					tags: { enabled: false, allowedTagIds: [] }
				},
				sort: {
					displayed: true,
					options: ['alphaAsc', 'alphaDesc', 'priceAsc', 'priceDesc', 'createdAsc', 'createdDesc'],
					default: 'alphaAsc'
				},
				view: { default: 'grid', hideToggle: false },
				pagination: { mode: 'loadMore', perPage: 12 },
				createdAt: now,
				updatedAt: now
			}
		},
		{ session, upsert: true }
	);
}

export const migrations = [
	{
		_id: new ObjectId('65281201e92e590e858af6cb'),
		name: 'Migrate CMS page content from Markdown to HTML',
		run: async (session: ClientSession) => {
			for await (const page of collections.cmsPages.find()) {
				await collections.cmsPages.updateOne(
					{
						_id: page._id
					},
					{
						$set: {
							content: marked(page.content)
						}
					},
					{ session }
				);
			}
		}
	},
	{
		_id: new ObjectId('39811201e92e590e858af8ba'),
		name: 'Adding actionSettings to products',
		run: async (session: ClientSession) => {
			await collections.products.updateMany(
				{},
				{
					$set: {
						actionSettings: {
							eShop: {
								visible: true,
								canBeAddedToBasket: true
							},
							retail: {
								visible: true,
								canBeAddedToBasket: true
							},
							googleShopping: {
								visible: true
							},
							nostr: {
								visible: true,
								canBeAddedToBasket: true
							}
						}
					}
				},
				{ session }
			);
		}
	},
	{
		_id: new ObjectId('653cbb1bd2af1254e82c928b'),
		name: 'Change user.backupInfo to user.recovery',
		run: async (session: ClientSession) => {
			await collections.users.dropIndex('backupInfo.npub_1').catch(console.error);
			await collections.users.dropIndex('backupInfo.email_1').catch(console.error);

			await collections.users.updateMany(
				{
					backupInfo: { $exists: true }
				},
				{
					$rename: {
						backupInfo: 'recovery'
					}
				},
				{ session }
			);
		}
	},
	{
		name: 'Add tagIds to products',
		_id: new ObjectId('653cbb1bd2af1254e82c928c'),
		run: async (session: ClientSession) => {
			await collections.products.updateMany(
				{
					tagIds: { $exists: false }
				},
				{
					$set: {
						tagIds: []
					}
				},
				{ session }
			);
		}
	},
	{
		name: 'Add amountsInOtherCurrencies to orders',
		_id: new ObjectId('6567c2700000000000000000'),
		run: async (session: ClientSession) => {
			for await (const order of collections.orders.find(
				{ amountsInOtherCurrencies: { $exists: false } },
				{ session }
			)) {
				// @ts-expect-error migration stuff
				order.amountsInOtherCurrencies = {
					main: {
						// @ts-expect-error migration stuff
						...('totalReceived' in order.payment &&
							// @ts-expect-error migration stuff
							typeof order.payment.totalReceived === 'number' && {
								totalReceived: {
									currency: 'SAT',
									// @ts-expect-error migration stuff
									amount: order.payment.totalReceived
								}
							}),
						totalPrice: {
							// @ts-expect-error migration stuff
							currency: order.totalPrice.currency,
							// @ts-expect-error migration stuff
							amount: order.totalPrice.amount
						},
						...(order.vat && {
							vat: {
								// @ts-expect-error migration stuff
								currency: order.vat.price.currency,
								// @ts-expect-error migration stuff
								amount: order.vat.price.amount
							}
						})
					},
					priceReference: {
						// @ts-expect-error migration stuff
						...('totalReceived' in order.payment &&
							// @ts-expect-error migration stuff
							typeof order.payment.totalReceived === 'number' && {
								totalReceived: {
									currency: 'SAT',
									// @ts-expect-error migration stuff
									amount: order.payment.totalReceived
								}
							}),
						totalPrice: {
							// @ts-expect-error migration stuff
							currency: order.totalPrice.currency,
							// @ts-expect-error migration stuff
							amount: order.totalPrice.amount
						},
						...(order.vat && {
							vat: {
								// @ts-expect-error migration stuff
								currency: order.vat.price.currency,
								// @ts-expect-error migration stuff
								amount: order.vat.price.amount
							}
						})
					}
				};
				for (const item of order.items) {
					// @ts-expect-error migration stuff
					item.amountsInOtherCurrencies = {
						main: {
							price: {
								currency: item.product.price.currency,
								amount: item.product.price.amount * item.quantity
							}
						},
						priceReference: {
							price: {
								currency: item.product.price.currency,
								amount: item.product.price.amount * item.quantity
							}
						}
					};
				}

				await collections.orders.updateOne(
					{ _id: order._id },
					{
						$set: {
							// @ts-expect-error migration stuff
							amountsInOtherCurrencies: order.amountsInOtherCurrencies,
							items: order.items
						}
					},
					{ session }
				);
			}
		}
	},
	{
		name: 'Convert to multiple payments',
		_id: new ObjectId('65713a19c783f535de973957'),
		run: async (session: ClientSession) => {
			for await (const order of collections.orders.find(
				{ payments: { $exists: false }, payment: { $exists: true } },
				{ session }
			)) {
				for (const item of order.items) {
					// @ts-expect-error migration stuff
					item.currencySnapshot = item.amountsInOtherCurrencies ?? item.currencySnapshot;
				}
				// @ts-expect-error migration stuff
				order.currencySnapshot = order.amountsInOtherCurrencies ?? order.currencySnapshot;
				// @ts-expect-error migration stuff
				const legacyPayment: OrderPayment = order.payment;
				const payment: OrderPayment = {
					...legacyPayment,
					_id: new ObjectId(),
					// @ts-expect-error migration stuff
					price: order.totalPrice,
					currencySnapshot: {
						// @ts-expect-error migration stuff
						main: order.currencySnapshot.main.totalPrice,
						// @ts-expect-error migration stuff
						priceReference: order.currencySnapshot.priceReference.totalPrice,
						// @ts-expect-error migration stuff
						secondary: order.currencySnapshot.secondary?.totalPrice
					},
					// @ts-expect-error migration stuff
					lastStatusNotified: order.lastPaymentStatusNotified,
					// @ts-expect-error migration stuff
					invoice: order.invoice
				};
				await collections.orders.updateOne(
					{ _id: order._id },
					{
						$set: {
							payments: [payment],
							items: order.items,
							status: payment.status,
							currencySnapshot: order.currencySnapshot
						},
						$unset: {
							payment: '',
							amountsInOtherCurrencies: '',
							lastPaymentStatusNotified: '',
							invoice: ''
						}
					},
					{ session }
				);
			}
		}
	},
	{
		name: 'Update payments currencySnapshot',
		_id: new ObjectId('6577739b4feec6c5137a2202'),
		run: async (session: ClientSession) => {
			for await (const order of collections.orders.find(
				{ payments: { $exists: true } },
				{ session }
			)) {
				for (const payment of order.payments) {
					if (!payment.currencySnapshot) {
						continue;
					}
					if ('amount' in payment.currencySnapshot.main) {
						payment.currencySnapshot = {
							main: {
								// @ts-expect-error migration stuff
								price: payment.currencySnapshot.main
							},
							priceReference: {
								// @ts-expect-error migration stuff
								price: payment.currencySnapshot.priceReference
							},
							...(payment.currencySnapshot.secondary && {
								secondary: {
									price: payment.currencySnapshot.secondary
								}
							})
						};
					}
				}
				await collections.orders.updateOne(
					{ _id: order._id },
					{
						$set: {
							payments: order.payments
						}
					},
					{ session }
				);
			}
		}
	},
	{
		name: 'Change bankTransfer to bank-transfer',
		_id: new ObjectId('657f7c76602c2bc0ef4acef4'),
		run: async (session: ClientSession) => {
			let count = 10;
			while (count--) {
				const result = await collections.orders.updateMany(
					{
						'payments.method': 'bankTransfer'
					},
					{
						$set: {
							'payments.$.method': 'bank-transfer'
						}
					},
					{ session }
				);

				if (result.modifiedCount === 0) {
					break;
				}
			}
		}
	},
	{
		name: 'Convert VAT rate to array in orders',
		_id: new ObjectId('65bd8fc40914f6a599ede07d'),
		run: async (session: ClientSession) => {
			await collections.orders.updateMany(
				{ 'vat.price.currency': { $type: 'string' } },
				[
					{
						$set: {
							vat: ['$vat'],
							items: {
								$map: {
									input: '$items',
									as: 'item',
									in: {
										$mergeObjects: [
											'$$item',
											{
												vatRate: '$vat.rate'
											}
										]
									}
								}
							}
						}
					}
				],
				{ session }
			);
			await collections.orders.updateMany(
				{ 'currencySnapshot.main.vat.currency': { $type: 'string' } },
				[
					{
						$set: {
							'currencySnapshot.main.vat': ['$currencySnapshot.main.vat']
						}
					}
				],
				{ session }
			);
			await collections.orders.updateMany(
				{ 'currencySnapshot.priceReference.vat.currency': { $type: 'string' } },
				[
					{
						$set: {
							'currencySnapshot.priceReference.vat': ['$currencySnapshot.priceReference.vat']
						}
					}
				],
				{ session }
			);
			await collections.orders.updateMany(
				{ 'currencySnapshot.secondary.vat.currency': { $type: 'string' } },
				[
					{
						$set: {
							'currencySnapshot.secondary.vat': ['$currencySnapshot.secondary.vat']
						}
					}
				],
				{ session }
			);
		}
	},
	{
		name: 'Add alias to products',
		_id: new ObjectId('657dbb1bd2af2256e82c928c'),
		run: async (session: ClientSession) => {
			await collections.products.updateMany(
				{
					alias: { $exists: false }
				},
				[
					{
						$set: {
							alias: ['$_id']
						}
					}
				],
				{ session }
			);
		}
	},
	{
		name: 'Move basket-top & basket-bottom to cart-top & cart-bottom',
		_id: new ObjectId('65e0861038ba23d6e0eb8c32'),
		run: async (session: ClientSession) => {
			const basketTop = await collections.cmsPages.findOneAndDelete(
				{ _id: 'basket-top' },
				{ session }
			);
			if (basketTop.value) {
				await collections.cmsPages.insertOne(
					{
						...basketTop.value,
						_id: 'cart-top'
					},
					{ session }
				);
			}
			const basketBottom = await collections.cmsPages.findOneAndDelete(
				{ _id: 'basket-bottom' },
				{ session }
			);
			if (basketBottom.value) {
				await collections.cmsPages.insertOne(
					{
						...basketBottom.value,
						_id: 'cart-bottom'
					},
					{ session }
				);
			}
		}
	},
	{
		name: 'Remove user.** wildcard indexes',
		_id: new ObjectId('662a83f6b30d34879b2bbc1f'),
		run: async () => {
			await collections.carts.dropIndex('user.**_1').catch(console.error);
			await collections.paidSubscriptions.dropIndex('user.**_1').catch(console.error);
			await collections.orders.dropIndex('user.**_1').catch(console.error);
			await collections.personalInfo.dropIndex('user.**_1').catch(console.error);
		}
	},
	{
		name: 'Remove productId index',
		_id: new ObjectId('668c423519c3d2f1ba38344e'),
		run: async () => {
			await collections.pictures.dropIndex('productId_1').catch(console.error);
		}
	},
	{
		_id: new ObjectId('669a90d18bc5aaf40c863b63'),
		name: 'Adding actionSettings nostr to products and runtimeConfig',
		run: async (session: ClientSession) => {
			await collections.products.updateMany(
				{},
				{
					$set: {
						'actionSettings.nostr': {
							visible: true,
							canBeAddedToBasket: true
						}
					}
				},
				{ session }
			);
			await collections.runtimeConfig.updateOne(
				{ _id: 'productActionSettings' },
				{
					$set: {
						'data.nostr': {
							visible: true,
							canBeAddedToBasket: true
						}
					}
				},
				{ session }
			);
		}
	},
	{
		_id: new ObjectId('67fd2c1f33909ff6cd56839b'),
		name: 'Replace plausibleScriptUrl with analyticsScriptSnippet',
		run: async (session: ClientSession) => {
			const old = await collections.runtimeConfig.findOne(
				{ _id: 'plausibleScriptUrl' },
				{ session }
			);

			if (!old) {
				return;
			}

			await collections.runtimeConfig.deleteOne({ _id: 'plausibleScriptUrl' }, { session });

			await collections.runtimeConfig.insertOne(
				{
					_id: 'analyticsScriptSnippet',
					data: `<script defer data-domain="${new URL(ORIGIN).hostname}" src="${
						old.data
					}" data-exclude="/admin/*, /admin-*"></script>`,
					updatedAt: old.updatedAt
				},
				{ session }
			);
		}
	},
	{
		_id: new ObjectId('680751f0e6ba7ca6454423d0'),
		name: 'Add mode to existing discounts',
		run: async (session: ClientSession) => {
			await collections.discounts.updateMany(
				{ percentage: { $exists: true }, mode: { $exists: false } },
				{ $set: { mode: 'percentage' } },
				{ session }
			);
		}
	},
	{
		_id: new ObjectId('68230a070000000000000000'),
		name: 'Ensure payment processor is set on lightning payments',
		run: async (session: ClientSession) => {
			await collections.orders.updateMany(
				{ payments: { $elemMatch: { method: 'lightning', processor: { $exists: false } } } },
				{ $set: { 'payments.$.processor': 'lnd' } },
				{ session }
			);
		}
	},
	{
		_id: new ObjectId('68246400cd3efad54fa14bb3'),
		name: 'Replace usersDarkDefaultTheme and employeesDarkDefaultTheme',
		run: async (session: ClientSession) => {
			// MIGRATION 1 — usersDarkDefaultTheme => visitorDarkLightMode
			const oldVisitor = await collections.runtimeConfig.findOne(
				{ _id: 'usersDarkDefaultTheme' },
				{ session }
			);

			await collections.runtimeConfig.updateOne(
				{ _id: 'visitorDarkLightMode' },
				{
					$set: {
						data: oldVisitor && oldVisitor.data === true ? 'dark' : 'light',
						updatedAt: oldVisitor ? oldVisitor.updatedAt : new Date()
					}
				},
				{ upsert: true, session }
			);

			if (oldVisitor) {
				await collections.runtimeConfig.deleteOne({ _id: 'usersDarkDefaultTheme' }, { session });
			}

			// MIGRATION 2 — employeesDarkDefaultTheme => employeeDarkLightMode
			const oldEmployee = await collections.runtimeConfig.findOne(
				{ _id: 'employeesDarkDefaultTheme' },
				{ session }
			);

			await collections.runtimeConfig.updateOne(
				{ _id: 'employeeDarkLightMode' },
				{
					$set: {
						data: oldEmployee && oldEmployee.data === true ? 'dark' : 'light',
						updatedAt: oldEmployee ? oldEmployee.updatedAt : new Date()
					}
				},
				{ upsert: true, session }
			);

			if (oldEmployee) {
				await collections.runtimeConfig.deleteOne(
					{ _id: 'employeesDarkDefaultTheme' },
					{ session }
				);
			}
		}
	},
	{
		_id: new ObjectId('682df8048d5704e22e41212b'),
		name: 'Add hasPosOptions to all user with roleID=point-of-sale',
		run: async (session: ClientSession) => {
			await collections.users.updateMany(
				{ roleId: 'point-of-sale' },
				{ $set: { hasPosOptions: true } },
				{ session }
			);
		}
	},
	{
		_id: new ObjectId('685e7b8042317d9719fb0b7b'),
		name: 'Remove freeQuantity from cart items',
		run: async (session: ClientSession) => {
			await collections.carts.updateMany(
				{},
				{ $unset: { 'items.$[].freeQuantity': 1 } },
				{ session }
			);
		}
	},
	{
		_id: new ObjectId('684af38a6fbd314f44a84f88'),
		name: 'Set standalone for products with hasVariations',
		run: async (session: ClientSession) => {
			await collections.products.updateMany(
				{ hasVariations: true, standalone: { $ne: true } },
				{ $set: { standalone: true } },
				{ session }
			);
		}
	},
	{
		_id: new ObjectId('68e52126bf9841f187344d14'),
		name: 'Create default PoS payment subtype: Cash',
		run: async (session: ClientSession) => {
			const existingCount = await collections.posPaymentSubtypes.countDocuments({}, { session });
			if (existingCount > 0) {
				console.log('PoS payment subtypes already exist, skipping migration');
				return;
			}

			const language = await defaultLanguage(session);
			const defaultSubtype: PosPaymentSubtype = {
				_id: new ObjectId(),
				slug: 'cash',
				name: defaultLanguageText(language, 'admin.posPayments.defaultCashName'),
				description: defaultLanguageText(language, 'admin.posPayments.defaultCashDescription'),
				sortOrder: 1,
				createdAt: new Date(),
				updatedAt: new Date()
			};

			await collections.posPaymentSubtypes.insertOne(defaultSubtype, { session });

			console.log('Created default PoS payment subtype: Cash');
		}
	},
	{
		_id: new ObjectId('67558e01e92e590e858af9cd'),
		name: 'Create default tag group for existing POS configurations',
		run: async (session: ClientSession) => {
			const existingGroups = await collections.tagGroups.countDocuments({}, { session });
			if (existingGroups > 0) {
				return;
			}

			const config = await collections.runtimeConfig.findOne({ _id: 'posTouchTag' }, { session });
			const posTouchTag = (config?.data as string[]) ?? [];

			if (posTouchTag.length === 0) {
				return;
			}

			await collections.tagGroups.insertOne(
				{
					_id: new ObjectId().toHexString(),
					name: 'All Tags',
					tagIds: posTouchTag,
					order: 0,
					createdAt: new Date(),
					updatedAt: new Date()
				},
				{ session }
			);
		}
	},
	{
		_id: new ObjectId('679145a0e92e590e858af001'),
		name: 'Seed default tag families',
		run: async (session: ClientSession) => {
			const existingCount = await collections.tagFamilies.countDocuments({}, { session });
			if (existingCount > 0) {
				return;
			}

			const defaultFamilies = [
				{ _id: 'creators', name: 'Creators', order: 1 },
				{ _id: 'retailers', name: 'Retailers', order: 2 },
				{ _id: 'events', name: 'Events', order: 3 },
				{ _id: 'temporal', name: 'Temporal', order: 4 }
			];

			await collections.tagFamilies.insertMany(
				defaultFamilies.map((f) => ({
					...f,
					createdAt: new Date(),
					updatedAt: new Date()
				})),
				{ session }
			);
		}
	},
	{
		_id: new ObjectId('6a0f4880e92e590e85af2535'),
		name: 'Round product prices to integer for zero-decimal currencies (issue #2535)',
		run: async (session: ClientSession) => {
			// SAT excluded: crypto unit, already integer.
			const ZERO_DECIMAL_CURRENCIES = CURRENCIES.filter(
				(c) => FRACTION_DIGITS_PER_CURRENCY[c] === 0 && c !== 'SAT'
			);

			await collections.products.updateMany(
				{ 'price.currency': { $in: ZERO_DECIMAL_CURRENCIES } },
				[
					{
						$set: {
							'price.amount': { $round: ['$price.amount', 0] },
							'price.precision': 0
						}
					}
				],
				{ session }
			);
		}
	},
	{
		_id: new ObjectId('660d1e8a2f1e0c0001787001'),
		name: 'Seed default searchlist (issue #1787)',
		run: async (session: ClientSession) => {
			await ensureDefaultSearchlist(session);
		}
	},
	{
		_id: new ObjectId('660d1e8a2f1e0c0001787002'),
		name: 'Backfill displayWidgetName + hideSearchbar on default searchlist (issue #1787)',
		run: async (session: ClientSession) => {
			await collections.searchlists.updateMany(
				{ displayWidgetName: { $exists: false } },
				{ $set: { displayWidgetName: false, updatedAt: new Date() } },
				{ session }
			);
			await collections.searchlists.updateOne(
				{ _id: 'default' },
				{ $set: { hideSearchbar: true, updatedAt: new Date() } },
				{ session }
			);
		}
	},
	{
		_id: new ObjectId('660d1e8a2f1e0c0001787003'),
		name: 'Backfill filters.tags on searchlists (issue #1787)',
		run: async (session: ClientSession) => {
			await collections.searchlists.updateMany(
				{ 'filters.tags': { $exists: false } },
				{
					$set: {
						'filters.tags': { enabled: false, allowedTagIds: [] },
						updatedAt: new Date()
					}
				},
				{ session }
			);
		}
	},
	{
		_id: new ObjectId('660d1e8a2f1e0c0001787004'),
		name: 'Seed search searchlist (issue #1787)',
		run: async (session: ClientSession) => {
			await ensureSearchSearchlist(session);
		}
	},
	{
		_id: new ObjectId('6b1f4880e92e590e85af2388'),
		name: 'Move subscription duration to product level (issue #2388)',
		run: async (session: ClientSession) => {
			const config = await collections.runtimeConfig.findOne(
				{ _id: 'subscriptionDuration' },
				{ session }
			);
			const globalDuration = (config?.data as SubscriptionDuration) ?? 'month';
			await collections.products.updateMany(
				{ type: 'subscription', subscriptionDuration: { $exists: false } },
				{ $set: { subscriptionDuration: globalDuration } },
				{ session }
			);
		}
	},
	{
		_id: new ObjectId('6b1f4880e92e590e85af2636'),
		name: 'Backfill stable ids on layout links + re-key link translations (issue #2636)',
		run: async (session: ClientSession) => {
			const LINK_KEYS = ['topbarLinks', 'navbarLinks', 'footerLinks'] as const;
			// Stable ids of the default (baseConfig) links, by position — used to re-key overrides
			// on shops that never customized their main links (no runtimeConfig doc to read ids from).
			const DEFAULT_IDS: Record<(typeof LINK_KEYS)[number], string[]> = {
				topbarLinks: ['session', 'search'],
				navbarLinks: ['home', 'catalog'],
				footerLinks: ['terms', 'privacy']
			};
			type Link = { id?: string; label: string; href: string };

			// 1. Backfill an id on every customized main link (docs the operator saved via
			//    /admin/layout). Un-customized shops keep baseConfig defaults, which already ship
			//    stable ids, so there is no DB doc to touch.
			const mainIdsByKey: Record<string, string[]> = {};
			for (const key of LINK_KEYS) {
				const doc = await collections.runtimeConfig.findOne({ _id: key }, { session });
				if (doc && Array.isArray(doc.data)) {
					const links = (doc.data as Link[]).map((l) => ({
						id: l.id || crypto.randomUUID(),
						label: l.label,
						href: l.href
					}));
					await collections.runtimeConfig.updateOne(
						{ _id: key },
						{ $set: { data: links, updatedAt: new Date() } },
						{ session }
					);
					mainIdsByKey[key] = links.map((l) => l.id);
				} else {
					mainIdsByKey[key] = DEFAULT_IDS[key];
				}
			}

			// 2. Re-key each locale's link overrides from array position to the main link id. The
			//    stored overrides were positionally aligned with the main config, so position i maps
			//    to mainIdsByKey[key][i]; entries beyond the main config (or fully empty) are dropped.
			const configDocs = await collections.runtimeConfig.find({}, { session }).toArray();
			for (const doc of configDocs) {
				const docId = doc._id as string;
				if (
					typeof docId !== 'string' ||
					!docId.startsWith('translations.') ||
					!docId.endsWith('.config')
				) {
					continue;
				}
				const data = doc.data as Record<string, unknown> | null;
				if (!data) {
					continue;
				}
				let changed = false;
				for (const key of LINK_KEYS) {
					const arr = data[key];
					if (Array.isArray(arr) && arr.some((e) => e && typeof e === 'object' && !('id' in e))) {
						const mainIds = mainIdsByKey[key] ?? [];
						data[key] = (arr as Link[])
							.map((t, i) =>
								mainIds[i] ? { id: mainIds[i], label: t.label ?? '', href: t.href ?? '' } : null
							)
							.filter((x): x is { id: string; label: string; href: string } =>
								Boolean(x && (x.label || x.href))
							);
						changed = true;
					}
				}
				if (changed) {
					await collections.runtimeConfig.updateOne(
						{ _id: doc._id },
						{ $set: { data, updatedAt: new Date() } },
						{ session }
					);
				}
			}
		}
	},
	{
		_id: new ObjectId('6b1f4880e92e590e85af2492'),
		name: 'Drop single-currency (SAT) amount from order.vat; amounts live in currencySnapshot (issue #2492)',
		run: async (session: ClientSession) => {
			// Old orders stored order.vat[].price/partialPrice in the internal SAT unit. The correct
			// per-currency amounts are already frozen in currencySnapshot.*.vat, so we only need to
			// reduce each entry to its {rate, country} breakdown — no rate lookup required.
			const cursor = collections.orders.find({ 'vat.price': { $exists: true } } as Filter<Order>, {
				projection: { vat: 1 },
				session
			});
			for await (const order of cursor) {
				const vat = (order.vat ?? []).map(({ rate, country }) => ({ rate, country }));
				await collections.orders.updateOne({ _id: order._id }, { $set: { vat } }, { session });
			}
		}
	},
	{
		_id: new ObjectId('000000000000000000002504'),
		name: 'Backfill public discount price history (issue #2504)',
		run: async (session: ClientSession) => {
			const discounts = await collections.discounts
				.find({ mode: 'percentage' }, { session })
				.toArray();
			for (const discount of discounts) {
				if (!isPublicZeroCriteriaDiscount(discount)) {
					continue;
				}
				// Idempotent: skip discounts already represented in the price calendar.
				const already = await collections.accountingLogs.findOne(
					{ eventType: 'discountPublicPriceChange', objectId: discount._id },
					{ session }
				);
				if (already) {
					continue;
				}
				await collections.accountingLogs.insertOne(
					{
						_id: new ObjectId(),
						eventType: 'discountPublicPriceChange',
						objectType: 'discount',
						objectId: discount._id,
						before: null,
						after: publicDiscountPriceSnapshot(discount),
						createdAt: discount.createdAt ?? new Date()
					},
					{ session }
				);
			}
		}
	},
	{
		_id: new ObjectId('6b1f4880e92e590e85af0878'),
		name: 'Backfill translations on untouched default CMS pages (issue #878)',
		run: async (session: ClientSession) => {
			const pages = await collections.cmsPages
				.find(
					{ _id: { $in: [...DEFAULT_CMS_PAGES] } },
					{ projection: { _id: 1, title: 1, content: 1, translations: 1 }, session }
				)
				.toArray();

			for (const page of pages) {
				const slug = page._id as (typeof DEFAULT_CMS_PAGES)[number];
				if (
					!isUntouchedDefaultCmsPage(slug, page) ||
					(page.translations && Object.keys(page.translations).length > 0)
				) {
					continue;
				}
				const { translations } = buildDefaultCmsPageFields(slug);
				await collections.cmsPages.updateOne(
					{ _id: slug },
					{ $set: { translations, updatedAt: new Date() } },
					{ session }
				);
			}
		}
	},
	{
		_id: new ObjectId('6b2a91c4e92e590e85af1120'),
		name: 'Translate the untouched default PoS cash subtype (issue #878)',
		run: async (session: ClientSession) => {
			const language = await defaultLanguage(session);
			const name = defaultLanguageText(language, 'admin.posPayments.defaultCashName');
			const description = defaultLanguageText(language, 'admin.posPayments.defaultCashDescription');
			if (name === 'Cash' && description === 'Cash payments') {
				return;
			}
			// Only the untouched English default is rewritten: a shop that renamed its cash
			// subtype keeps its own wording.
			await collections.posPaymentSubtypes.updateOne(
				{ slug: 'cash', name: 'Cash', description: 'Cash payments' },
				{ $set: { name, description, updatedAt: new Date() } },
				{ session }
			);
		}
	},
	{
		_id: new ObjectId('6b1f4880e92e590e85af2568'),
		name: 'Drop the null booking spec stored on products created without one (issue #2568)',
		run: async (session: ClientSession) => {
			await collections.products.updateMany(
				{ bookingSpec: { $type: 'null' } },
				{ $unset: { bookingSpec: '' } },
				{ session }
			);
		}
	},
	{
		_id: new ObjectId('000000000000000000002899'),
		name: 'Attest the SSO e-mails the large providers released, on sessions predating the flag',
		run: async (session: ClientSession) => {
			// An SSO address only identifies a customer once the provider attests it. Sessions
			// written before that flag existed carry none, so their address stops matching orders
			// it used to match — for up to a year, until the customer signs in again.
			//
			// These four release only an address they own, which is why `hooks.server.ts` marks
			// their new sessions verified outright; this backfills the ones already stored.
			// Entries from an operator-configured OIDC server are deliberately left alone: be-BOP
			// cannot know whether that server checks addresses, which is the whole point of the
			// flag. They are told apart by their id shape — Auth.js prefixes it with the provider
			// name, an OIDC `sub` is arbitrary — so naming an OIDC slug after a provider is not
			// enough to be trusted here.
			const AUTHJS_PROVIDERS = ['github', 'google', 'facebook', 'twitter'];

			await collections.sessions.updateMany(
				{
					sso: {
						$elemMatch: {
							provider: { $in: AUTHJS_PROVIDERS },
							emailVerified: { $exists: false }
						}
					}
				},
				{ $set: { 'sso.$[entry].emailVerified': true } },
				{
					session,
					arrayFilters: [
						{
							'entry.emailVerified': { $exists: false },
							$or: AUTHJS_PROVIDERS.map((provider) => ({
								'entry.provider': provider,
								'entry.id': { $regex: `^${provider}-` }
							}))
						}
					]
				}
			);
		}
	},
	{
		_id: new ObjectId('6b35c2a0e92e590e85af2834'),
		name: 'Gather customer opt-in answers into one consent record per address (issue #2834)',
		// One transaction over every customer file outlives MongoDB's 60-second limit on a large shop,
		// and then fails at every start without ever getting through: the files go in batches, each
		// committed on its own. A run cut short starts over, which rewrites the same answers.
		batched: true,
		run: async () => {
			// Oldest first: for an address several files hold, the most recent answer is written last
			// and wins, a withdrawal included. Answers are never added up across files.
			const files = collections.personalInfo
				.find(
					{ newsletter: { $exists: true } },
					{ projection: { email: 1, npub: 1, user: 1, newsletter: 1 } }
				)
				.sort({ updatedAt: 1, _id: 1 });
			let batch: PersonalInfo[] = [];
			for await (const file of files) {
				batch.push(file);
				if (batch.length === CONSENT_MIGRATION_BATCH_SIZE) {
					await migrateConsentAnswers(batch);
					batch = [];
				}
			}
			if (batch.length) {
				await migrateConsentAnswers(batch);
			}
		}
	}
];

const CONSENT_MIGRATION_BATCH_SIZE = 1000;
const LEGACY_OPTIN_IDS: string[] = [
	LEGACY_CONSENT_OPTIN_IDS.seller,
	LEGACY_CONSENT_OPTIN_IDS.partner
];

/**
 * Writes the newsletter answers of a batch of customer files to the consent records, in one
 * transaction. A file holding both an e-mail and an npub gives a record carrying both: the
 * customer finds it whichever way they sign in, and their first save keeps one address. A
 * customer who signed in with Google, Facebook & co holds their address among the secondary ones.
 */
async function migrateConsentAnswers(files: PersonalInfo[]): Promise<void> {
	await withTransaction(async (session) => {
		for (const file of files) {
			const email = file.email || file.user?.email || file.user?.secondaryEmails?.[0];
			const npub = file.npub || file.user?.npub;
			if (!email && !npub) {
				continue;
			}
			const optinIds: string[] = [
				...(file.newsletter?.seller ? [LEGACY_CONSENT_OPTIN_IDS.seller] : []),
				...(file.newsletter?.partner ? [LEGACY_CONSENT_OPTIN_IDS.partner] : [])
			];
			const existing =
				(email && (await collections.consentRecords.findOne({ email }, { session }))) ||
				(npub && (await collections.consentRecords.findOne({ npub }, { session }))) ||
				null;
			const now = new Date();
			if (existing) {
				const npubFree =
					npub &&
					!existing.npub &&
					!(await collections.consentRecords.findOne({ npub }, { session }));
				// This file is more recent than the one that wrote the record: its answer replaces the
				// historical opt-ins, and any other opt-in the record holds is kept.
				const withdrawn = LEGACY_OPTIN_IDS.filter(
					(id) => !optinIds.includes(id) && existing.acceptedAt?.[id]
				);
				await collections.consentRecords.updateOne(
					{ _id: existing._id },
					{
						$set: {
							optinIds: [
								...existing.optinIds.filter((id) => !LEGACY_OPTIN_IDS.includes(id)),
								...optinIds
							],
							...(email && !existing.email && { email }),
							...(npubFree && { npub }),
							updatedAt: now
						},
						...(withdrawn.length > 0 && {
							$unset: Object.fromEntries(withdrawn.map((id) => [`acceptedAt.${id}`, '']))
						})
					},
					{ session }
				);
			} else if (optinIds.length) {
				await collections.consentRecords.insertOne(
					{
						_id: new ObjectId(),
						...(email && { email }),
						...(npub && { npub }),
						optinIds,
						createdAt: now,
						updatedAt: now
					},
					{ session }
				);
			}
		}
	});
}

/**
 * Migrations cannot import runtimeConfig: runtime-config.ts imports runMigrations, which
 * would make the cycle. Read the shop language straight from its collection instead.
 */
async function defaultLanguage(session: ClientSession): Promise<LanguageKey> {
	const doc = await collections.runtimeConfig.findOne({ _id: 'defaultLanguage' }, { session });
	const value = doc?.data;
	return typeof value === 'string' && value in languages ? (value as LanguageKey) : 'en';
}

export async function runMigrations() {
	if (env.VITEST) {
		return;
	}

	/**
	 * Before the lock, and before both early returns below.
	 *
	 * A brand-new shop records every migration as done and returns; an instance that loses the lock
	 * returns too. Seeding at the end of this function made it conditional on a path a first start
	 * never takes, so a shop pointed at an empty database and started once had no searchlist at all,
	 * and only a restart gave it one.
	 *
	 * Safe here: both are idempotent and depend on no migration. They also re-create a list somebody
	 * removed straight from Mongo — the admin refuses to delete them, a shell does not.
	 */
	await ensureDefaultSearchlist();
	await ensureSearchSearchlist();
	await ensureDefaultConsentOptins();

	const lock = await Lock.tryAcquire('migrations');
	if (!lock) {
		return;
	}

	try {
		const migrationsInDb = await collections.migrations.find().toArray();

		if (!migrationsInDb.length) {
			console.log("marking all migrations as done, since there's no record of them in the db");
			await collections.migrations.insertMany(
				migrations.map((migration) => ({
					_id: migration._id,
					name: migration.name,
					createdAt: new Date(),
					updatedAt: new Date()
				}))
			);
			console.log('done');
			return;
		}

		const migrationsToRun = migrations.filter(
			(migration) =>
				!migrationsInDb.find((migrationInDb) => migrationInDb._id.equals(migration._id))
		);

		for (const migration of migrationsToRun) {
			console.log('running migration', migration.name);
			if ('batched' in migration && migration.batched) {
				// It commits its own batches: recorded once the last one is done, so that a run cut
				// short starts over at the next start.
				await migration.run();
				await collections.migrations.insertOne({
					_id: migration._id,
					name: migration.name,
					createdAt: new Date(),
					updatedAt: new Date()
				});
				console.log('done');
				continue;
			}
			await withTransaction(async (session) => {
				await collections.migrations.insertOne(
					{
						_id: migration._id,
						name: migration.name,
						createdAt: new Date(),
						updatedAt: new Date()
					},
					{ session }
				);
				await migration.run(session);
			});
			console.log('done');
		}
	} finally {
		lock.destroy();
	}

	/**
	 * Only the lock holder gets here, and it has just written those records itself: a count that
	 * never catches up means one was lost, not that another instance is still working. Waiting for
	 * ever on it kept the mismatch silent while the instance served traffic.
	 */
	const waitUntil = Date.now() + 60_000;
	for (;;) {
		const recorded = await collections.migrations.countDocuments();
		if (recorded >= migrations.length) {
			break;
		}
		if (Date.now() > waitUntil) {
			console.error(
				`migrations: ${recorded} recorded for ${migrations.length} known, still short after 60s — carrying on`
			);
			break;
		}
		await new Promise((resolve) => setTimeout(resolve, 1000));
	}
}
