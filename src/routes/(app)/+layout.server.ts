import { ORIGIN } from '$lib/server/env-config';
import { adminPrefix } from '$lib/server/admin.js';
import { getCartFromDb } from '$lib/server/cart.js';
import { cmsFromContent } from '$lib/server/cms.js';
import { collections } from '$lib/server/database';
import { picturesForProducts } from '$lib/server/picture.js';
import { pojo } from '$lib/server/pojo.js';
import { SALE_LOCK_PROJECTION, withoutWhitelist } from '$lib/server/saleLock';
import { runtimeConfig } from '$lib/server/runtime-config';
import { freeProductsForUser, resolveSubscriptionDuration } from '$lib/server/subscriptions';
import type { DigitalFile } from '$lib/types/DigitalFile';
import { subscriptionRightsQuery } from '$lib/server/user.js';
import { userIdentifier } from '$lib/server/user.js';
import type { CMSPage } from '$lib/types/CmsPage.js';
import type { Product } from '$lib/types/Product';
import { UrlDependency } from '$lib/types/UrlDependency';
import type { VatProfile } from '$lib/types/VatProfile.js';
import { groupBy } from '$lib/utils/group-by';
import { mergeLocalizedById } from '$lib/utils/mergeLocalizedById';
import { error, redirect } from '@sveltejs/kit';
import type { PickDeep, SetRequired } from 'type-fest';
import type { UserIdentifier } from '$lib/types/UserIdentifier';
import type { Cart } from '$lib/types/Cart';
import { computeDeliveryFees, computePriceInfo } from '$lib/cart';
import { UNDERLYING_CURRENCY } from '$lib/types/Currency';
import { isAlpha2CountryCode } from '$lib/types/Country';
import {
	collectUserAddresses,
	discountUnitsTakenBy,
	getActivePercentageDiscounts,
	isAuthenticated,
	selectBestDiscount,
	webChannelForUser
} from '$lib/server/discount';
import { translatedText } from '$lib/server/translatedText';

/**
 * Per-entry merge of a per-language link override with the main config. The translation page
 * pads the saved array to match the main length, with `{ label: '', href: '' }` placeholders
 * for rows the translator left blank — this helper falls back to the corresponding main entry
 * for any such placeholder, so partial translations don't blank out untranslated links.
 */
async function getCartAndRemoveSomeItems(userIdentifier: UserIdentifier): Promise<Cart> {
	const cartInDb = await getCartFromDb({ user: userIdentifier });

	const now = new Date();

	const itemsAfterRemoval = cartInDb.items.filter((item) => {
		if (!item.booking) {
			return true;
		}
		// Future bookings stay. Past bookings (start in the past) only stay while their window
		// has not ended yet — covers same-day single-slot bookings and multi-day ranges that
		// include today. The previous version used an is24h === durationMs check that silently
		// dropped any multi-day booking starting today.
		return item.booking.start >= now || item.booking.end > now;
	});

	if (itemsAfterRemoval.length !== cartInDb.items.length) {
		await collections.carts.updateOne(
			{ _id: cartInDb._id },
			{ $set: { items: itemsAfterRemoval } }
		);
	}
	return { ...cartInDb, items: itemsAfterRemoval };
}

export async function load(params) {
	if (!runtimeConfig.isAdminCreated) {
		if (params.locals.user) {
			throw error(
				400,
				"Admin account hasn't been created yet. Please open a new private window to create admin account"
			);
		}
		if (params.url.pathname !== `${adminPrefix()}/login`) {
			throw redirect(302, `${adminPrefix()}/login`);
		}
	}

	const { depends, locals } = params;

	depends(UrlDependency.Cart);

	const user = userIdentifier(locals);
	const [cart, logoPicture] = await Promise.all([
		getCartAndRemoveSomeItems(user),
		runtimeConfig.logo.pictureId
			? (await collections.pictures.findOne({ _id: runtimeConfig.logo.pictureId })) || undefined
			: undefined
	]);

	const [
		logoPictureDark,
		footerPicture,
		vatProfiles,
		products,
		digitalFiles,
		productPictures,
		paidSubs
	] = await Promise.all([
		runtimeConfig.logo.darkModePictureId
			? (await collections.pictures.findOne({ _id: runtimeConfig.logo.darkModePictureId })) ||
			  logoPicture
			: logoPicture,
		runtimeConfig.footerLogoId
			? (await collections.pictures.findOne({ _id: runtimeConfig.footerLogoId })) || undefined
			: undefined,
		await collections.vatProfiles
			.find({})
			.project<Pick<VatProfile, '_id' | 'name' | 'rates'>>({ _id: 1, name: 1, rates: 1 })
			.map((p) => ({ _id: p._id.toString(), name: p.name, rates: p.rates }))
			.toArray(),
		cart.items.length
			? await collections.products
					.find({ _id: { $in: cart.items.map((it) => it.productId) } })
					.project<
						PickDeep<
							Product,
							| '_id'
							| 'name'
							| 'price'
							| 'shortDescription'
							| 'tagIds'
							| 'type'
							| 'availableDate'
							| 'shipping'
							| 'preorder'
							| 'deliveryFees'
							| 'applyDeliveryFeesOnlyOnce'
							| 'requireSpecificDeliveryFee'
							| 'payWhatYouWant'
							| 'free'
							| 'standalone'
							| 'maxQuantityPerOrder'
							| 'stock'
							| 'stockReference'
							| 'requiresAuthentication'
							| 'whitelist'
							| 'maxQuantityPerUser'
							| 'subscriptionReminderSeconds'
							| 'isTicket'
							| 'vatProfileId'
							| 'paymentMethods'
							| 'variationLabels'
							| 'variationFamilies'
							| 'bookingSpec.slotMinutes'
							| 'subscriptionDuration'
						>
					>({
						...SALE_LOCK_PROJECTION,
						_id: 1,
						name: { $ifNull: [`$translations.${locals.language}.name`, '$name'] },
						price: 1,
						shortDescription: {
							$ifNull: [`$translations.${locals.language}.shortDescription`, '$shortDescription']
						},
						tagIds: 1,
						type: 1,
						shipping: 1,
						availableDate: 1,
						preorder: 1,
						deliveryFees: 1,
						applyDeliveryFeesOnlyOnce: 1,
						requireSpecificDeliveryFee: 1,
						payWhatYouWant: 1,
						free: 1,
						standalone: 1,
						maxQuantityPerOrder: 1,
						stock: 1,
						stockReference: 1,
						vatProfileId: 1,
						paymentMethods: 1,
						'bookingSpec.slotMinutes': 1,
						isTicket: 1,
						subscriptionDuration: 1,
						variationLabels: {
							$ifNull: [`$translations.${locals.language}.variationLabels`, '$variationLabels']
						},
						variationFamilies: 1
					})
					.map((p) =>
						runtimeConfig.deliveryFees.mode !== 'perItem' ? { ...p, deliveryFees: undefined } : p
					)
					.toArray()
			: [],
		cart.items.length
			? await collections.digitalFiles
					.find<SetRequired<DigitalFile, 'productId'>>({
						productId: { $in: cart.items.map((it) => it.productId) }
					})
					.project<Pick<SetRequired<DigitalFile, 'productId'>, 'productId'>>({
						productId: 1,
						_id: 0
					})
					.toArray()
			: [],
		cart.items.length ? await picturesForProducts(cart.items.map((it) => it.productId)) : [],
		cart.items.length
			? collections.paidSubscriptions
					.find({ ...subscriptionRightsQuery(user), paidUntil: { $gt: new Date() } })
					.toArray()
			: []
	]);

	const productById = new Map(products.map((p) => [p._id, p]));
	const productPicturesById = new Map(productPictures.map((p) => [p.productId, p]));
	const digitalFilesByProductId = groupBy(digitalFiles, (df) => df.productId);

	// Pick the best applicable auto discount based on current cart conditions
	const activeDiscounts = cart.items.length ? await getActivePercentageDiscounts() : [];
	const bestAutoDiscount = activeDiscounts.length
		? selectBestDiscount(
				activeDiscounts,
				cart.items
					.map((item) => {
						const p = productById.get(item.productId);
						return p
							? {
									product: p,
									quantity: item.quantity,
									...(item.customPrice && { customPrice: item.customPrice })
							  }
							: undefined;
					})
					.filter((x) => x !== undefined),
				{
					userSubscriptionIds: paidSubs.map((s) => s.productId),
					promoCode: cart.promoCode,
					channel: webChannelForUser(params.locals.user?.hasPosOptions),
					userContactAddresses: collectUserAddresses(user),
					cartItems: cart.items.map((item) => ({
						productId: item.productId,
						quantity: item.quantity,
						tagIds: productById.get(item.productId)?.tagIds
					})),
					isLoggedIn: isAuthenticated(user),
					discountUnitsTaken: await discountUnitsTakenBy(
						user,
						activeDiscounts,
						webChannelForUser(params.locals.user?.hasPosOptions)
					)
				}
		  )
		: null;

	const cartItems = cart.items
		.map((item) => {
			const productDoc = productById.get(item.productId);
			const productPictureDoc = productPicturesById.get(item.productId);
			const digitalFilesDoc = digitalFilesByProductId[item.productId];

			if (!productDoc) {
				return undefined;
			}

			// The list of authorised customers is a shop secret: the evaluator reads it here, the
			// browser only ever learns that a product is locked.
			const productWithoutWhitelist = withoutWhitelist(pojo(productDoc));

			return {
				_id: item._id,
				product: {
					...productWithoutWhitelist,
					...(productDoc.type === 'subscription' && {
						subscriptionDuration: resolveSubscriptionDuration(productDoc)
					})
				},
				picture: productPictureDoc,
				booking: item.booking,
				digitalFilesCount: digitalFilesDoc?.length ?? 0,
				quantity: item.quantity,
				...(item.customPrice && { customPrice: item.customPrice }),
				...(item.chosenVariations && { chosenVariations: item.chosenVariations }),
				depositPercentage: item.depositPercentage,
				internalNote:
					item.internalNote && params.locals.user?.hasPosOptions
						? {
								value: item.internalNote?.value,
								updatedAt: item.internalNote?.updatedAt
						  }
						: undefined,
				// Manual discount (set on cart by POS staff) overrides automatic discount
				discountPercentage:
					item.discountPercentage ?? bestAutoDiscount?.discountByProduct.get(item.productId),
				discountJustification:
					item.discountJustification && params.locals.user?.hasPosOptions
						? item.discountJustification
						: undefined
			};
		})
		.filter((x) => x !== undefined);
	const cartFreeProductUnits = await freeProductsForUser(
		user,
		cartItems.map((item) => item.product._id)
	);
	const deliveryFees =
		locals.countryCode && isAlpha2CountryCode(locals.countryCode)
			? computeDeliveryFees(
					UNDERLYING_CURRENCY,
					locals.countryCode,
					cartItems,
					runtimeConfig.deliveryFees
			  )
			: NaN;
	const cartPriceInfo = computePriceInfo(cartItems, {
		bebopCountry: runtimeConfig.vatCountry,
		deliveryFees: {
			amount: deliveryFees || 0,
			currency: UNDERLYING_CURRENCY
		},
		deliveryFeesVatProfileId: runtimeConfig.deliveryFees.vatProfileId,
		deliveryFeesVatIncluded: runtimeConfig.deliveryFees.vatIncludedReference,
		freeProductUnits: cartFreeProductUnits,
		userCountry: locals.countryCode,
		vatExempted: runtimeConfig.vatExempted,
		vatNullOutsideSellerCountry: runtimeConfig.vatNullOutsideSellerCountry,
		vatSingleCountry: runtimeConfig.vatSingleCountry,
		vatProfiles
	});

	let cmsAgewall: CMSPage | null = null;
	if (runtimeConfig.ageRestriction.enabled && !locals.acceptAgeLimitation) {
		cmsAgewall = await collections.cmsPages.findOne(
			{
				_id: 'agewall'
			},
			{
				projection: {
					content: translatedText(locals.language, 'content'),
					title: { $ifNull: [`$translations.${locals.language}.title`, '$title'] },
					shortDescription: {
						$ifNull: [`$translations.${locals.language}.shortDescription`, '$shortDescription']
					},
					fullScreen: 1,
					maintenanceDisplay: 1
				}
			}
		);
	}

	return {
		isMaintenance: runtimeConfig.isMaintenance,
		vatExempted: runtimeConfig.vatExempted,
		exchangeRate: runtimeConfig.exchangeRate,
		countryCode: locals.countryCode,
		vatProfiles,
		email: locals.email || locals.sso?.find((sso) => sso.email)?.email,
		roleId: locals.user?.roleId,
		emailFromSso: !locals.email && locals.sso?.some((sso) => sso.email),
		npub: locals.npub,
		sso: locals.sso,
		userId: locals.user?._id.toString(),
		hasPosOptions: locals.user?.hasPosOptions,
		vatSingleCountry: runtimeConfig.vatSingleCountry,
		vatCountry: runtimeConfig.vatCountry,
		vatNullOutsideSellerCountry: runtimeConfig.vatNullOutsideSellerCountry,
		displayVatIncludedInProduct: runtimeConfig.displayVatIncludedInProduct,
		currencies: {
			main: runtimeConfig.mainCurrency,
			secondary: runtimeConfig.secondaryCurrency,
			priceReference: runtimeConfig.priceReferenceCurrency
		},
		brandName:
			runtimeConfig[`translations.${locals.language}.config`]?.brandName || runtimeConfig.brandName,
		locales: runtimeConfig.languages,
		logoPicture,
		logoPictureDark,
		logo: runtimeConfig.logo,
		footerLogoId: runtimeConfig.footerLogoId,
		ticketLogoId: runtimeConfig.ticketLogoId,
		footerPicture,
		usersDarkDefaultTheme: runtimeConfig.usersDarkDefaultTheme,
		employeesDarkefaulTheme: runtimeConfig.employeesDarkDefaultTheme,
		displayPoweredBy: runtimeConfig.displayPoweredBy,
		displayCompanyInfo: runtimeConfig.displayCompanyInfo,
		displayMainShopInfo: runtimeConfig.displayMainShopInfo,
		disableZoomProductPicture: runtimeConfig.disableZoomProductPicture,
		viewportContentWidth: runtimeConfig.viewportContentWidth,
		viewportFor: runtimeConfig.viewportFor,
		links: {
			// Resolve each localized nav array by stable link id (reorder/insert/delete safe, with
			// per-field fallback to the main config). See $lib/utils/mergeLocalizedById.
			footer: mergeLocalizedById(
				runtimeConfig.footerLinks,
				runtimeConfig[`translations.${locals.language}.config`]?.footerLinks
			),
			navbar: mergeLocalizedById(
				runtimeConfig.navbarLinks,
				runtimeConfig[`translations.${locals.language}.config`]?.navbarLinks
			),
			topbar: mergeLocalizedById(
				runtimeConfig.topbarLinks,
				runtimeConfig[`translations.${locals.language}.config`]?.topbarLinks
			),
			socialNetworkIcons: runtimeConfig.socialNetworkIcons
		},
		visitorDarkLightMode: runtimeConfig.visitorDarkLightMode,
		employeeDarkLightMode: runtimeConfig.employeeDarkLightMode,
		sellerIdentity: runtimeConfig.sellerIdentity,
		shopInformation: runtimeConfig.shopInformation,
		deliveryFees: runtimeConfig.deliveryFees,
		websiteLink: ORIGIN,
		cart: {
			items: cartItems,
			freeProductUnits: cartFreeProductUnits,
			priceInfo: cartPriceInfo,
			promoCode: cart.promoCode
		},
		confirmationBlocksThresholds: runtimeConfig.confirmationBlocksThresholds,
		cartMaxSeparateItems: runtimeConfig.cartMaxSeparateItems,
		physicalCartMinAmount: runtimeConfig.physicalCartMinAmount,
		disableLanguageSelector: runtimeConfig.disableLanguageSelector,
		hideCartInToolbar: runtimeConfig.hideCartInToolbar,
		hideCmsZonesOnMobile: runtimeConfig.hideCmsZonesOnMobile,
		displayFullWidthHeader: runtimeConfig.displayFullWidthHeader,
		displayFullWidthNavbar: runtimeConfig.displayFullWidthNavbar,
		displayFullWidthFooter: runtimeConfig.displayFullWidthFooter,
		displayFullWidthProductPages: runtimeConfig.displayFullWidthProductPages,
		displayFullWidthCmsPages: runtimeConfig.displayFullWidthCmsPages,
		mergeMobileMenus: runtimeConfig.mergeMobileMenus,
		hideThemeSelectorInToolbar: runtimeConfig.hideThemeSelectorInToolbar,
		notResponsive: runtimeConfig.viewportFor === 'no-one' ? true : false,
		cartPreviewInteractive: runtimeConfig.cartPreviewInteractive,
		removePopinProductPrice: runtimeConfig.removePopinProductPrice,
		...(cmsAgewall && {
			cmsAgewall,
			cmsAgewallData: await cmsFromContent({ desktopContent: cmsAgewall.content }, locals)
		}),
		sessionAcceptAgeLimitation: locals.acceptAgeLimitation
	};
}
