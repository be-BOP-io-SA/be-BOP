<script lang="ts">
	import { applyAction, enhance } from '$app/forms';
	import { productLabelWithVariations } from '$lib/types/Product';
	import { goto } from '$app/navigation';
	import { browser } from '$app/environment';
	import Picture from '$lib/components/Picture.svelte';
	import PriceTag from '$lib/components/PriceTag.svelte';
	import CheckoutFieldInput from '$lib/components/CheckoutFieldInput.svelte';
	import ProductType from '$lib/components/ProductType.svelte';
	import SubscriptionDurationLabel from '$lib/components/SubscriptionDurationLabel.svelte';
	import { computeDeliveryFees, computePriceInfo } from '$lib/cart';
	import { computeVatRate, extractVat } from '$lib/utils/vat';
	import IconInfo from '$lib/components/icons/IconInfo.svelte';
	import { toCurrency } from '$lib/utils/toCurrency.js';
	import { UNDERLYING_CURRENCY } from '$lib/types/Currency.js';
	import { MIN_SATOSHIS_FOR_BITCOIN_PAYMENT, type DiscountType } from '$lib/types/Order.js';
	import { useI18n } from '$lib/i18n';
	import NotificationAddressInput from '$lib/components/NotificationAddressInput.svelte';
	import { contactModesOrEmail } from '$lib/types/ContactMode';
	import { parseContactAddress } from '$lib/utils/contactAddress';
	import Trans from '$lib/components/Trans.svelte';
	import CmsDesign from '$lib/components/CmsDesign.svelte';
	import { formatBookedDates } from '$lib/utils/formatBookedDates.js';

	export let data;
	export let form;
	let submitting = false;

	let actionCount = 0;
	const defaultShippingCountry =
		(data.personalInfoConnected?.address?.country ?? data.countryCode) || data.vatCountry || 'FR';
	const digitalCountry = data.countryCode || data.vatCountry || 'FR';
	let country = defaultShippingCountry;
	let billingCountry = defaultShippingCountry;

	let isFreeVat = false;
	let addDiscount = false;
	let offerOrder = false;
	let discountAmount = 0;
	let discountType: DiscountType | undefined = undefined;
	$: {
		if (offerOrder) {
			discountType = 'percentage';
			discountAmount = 100;
		} else {
			if (discountType !== 'percentage' || discountAmount !== 100) {
				offerOrder = false;
			}
		}
	}

	let canOfferDeliveryFees = (data.hasPosOptions && data.deliveryFees.allowFreeForPOS) || false;
	let offerDeliveryFees = false;
	let orderFullyPaidOnLocation = canOfferDeliveryFees && data.defaultOnLocation;
	$: {
		offerDeliveryFees = orderFullyPaidOnLocation;
	}

	let multiplePaymentMethods = false;

	const { t, locale, countryName, sortedCountryCodes } = useI18n();

	const feedItems = [
		{ key: 'paymentStatus', label: t('checkout.paymentStatus') }
		// { key: 'productChanges', label: 'Product changes' },
		// { key: 'newsletter', label: 'Newsletter' }
	] as const;

	type FeedKey = (typeof feedItems)[number]['key'];

	// With no contact mode available, the customer still leaves an email the staff can use
	const contactModes = contactModesOrEmail(data.availableContactModes);

	// The email is preferred over the npub when the customer has both
	const prefilledEmail = contactModes.includes('email')
		? data.email || data.personalInfoConnected?.email || ''
		: '';
	const prefilledNpub = contactModes.includes('nostr')
		? data.npub || data.personalInfoConnected?.npub || ''
		: '';
	const addresses: Record<FeedKey, string> = {
		paymentStatus: data.hasPosOptions ? '' : prefilledEmail || prefilledNpub
	};

	function checkForm() {
		submitting = true;
		// The browser only fires `submit` once every field is valid, so it is submitting to the
		// server now; keep `submitting` true so the "Payer" button stays disabled until the server
		// response triggers a navigation (success) or a re-render with
		// `form?.paymentGenerationFailed` (failure).
	}

	// The selected option value: a plain PaymentMethod, or `custom:<id>` for a custom method.
	let paymentMethod: string | undefined = undefined;
	$: paymentOptions = paymentMethods.flatMap((method) =>
		method === 'custom'
			? (data.customPaymentMethods ?? []).map((m) => ({ value: `custom:${m.id}`, label: m.label }))
			: [{ value: method, label: t('checkout.paymentMethod.' + method) }]
	);
	$: paymentMethod = paymentOptions.some((option) => option.value === paymentMethod)
		? paymentMethod
		: paymentOptions[0]?.value;
	// The underlying PaymentMethod, for logic that keys on the method (discounts, POS, …).
	$: baseMethod = paymentMethod?.startsWith('custom:') ? 'custom' : paymentMethod;

	$: items = data.cart.items;
	// Live discount preview: payment method, shipping country, and billing country feed into a
	// context key that maps to the best auto-discount precomputed on the server.
	// Manual POS per-item discount (marked by discountJustification) always wins over auto.
	$: billingVisible =
		showBillingInfo || (isDigital && data.isBillingAddressMandatory) || isProfessionalOrder;
	// When billing section is hidden, billing falls back to shipping (matches orders.ts submit logic)
	$: effectiveBillingCountry = billingVisible ? billingCountry : country;
	$: shipKey = data.relevantShipCountries?.includes(country) ? country : '';
	$: billKey = data.relevantBillCountries?.includes(effectiveBillingCountry)
		? effectiveBillingCountry
		: '';
	// For a visitor who is not signed in, the address typed below may be on a discount's list, and
	// decides whether this browser session's subscriptions still count: the server recomputes the
	// prices for it, so the price shown is the one the order charges.
	let pricesForAddress:
		| { discountByContext: typeof data.discountByContext; freeProductUnits: Record<string, number> }
		| undefined;
	let pricesTimer: ReturnType<typeof setTimeout> | undefined;
	// Each address is asked about once: going back to one already answered asks nothing.
	const pricesByAddress = new Map<string, NonNullable<typeof pricesForAddress>>();
	$: askPricesForAddress(addresses.paymentStatus);
	function askPricesForAddress(typed: string | undefined) {
		clearTimeout(pricesTimer);
		// Nothing is asked while the address is being typed: only once it is one the order accepts.
		const parsed = parseContactAddress(typed, contactModes);
		if (!browser || !data.contactAddressCounts || 'error' in parsed) {
			pricesForAddress = undefined;
			return;
		}
		const address = parsed.address;
		const known = pricesByAddress.get(address.toLowerCase());
		if (known) {
			pricesForAddress = known;
			return;
		}
		pricesTimer = setTimeout(async () => {
			const response = await fetch('/checkout/prices', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ address })
			});
			const current = parseContactAddress(addresses.paymentStatus, contactModes);
			if (response.ok && 'address' in current && current.address === address) {
				pricesForAddress = await response.json();
				if (pricesForAddress) {
					pricesByAddress.set(address.toLowerCase(), pricesForAddress);
				}
			}
		}, 800);
	}
	$: discountTable = pricesForAddress?.discountByContext ?? data.discountByContext;
	$: contextDiscountMap = baseMethod
		? discountTable?.[`${shipKey}|${billKey}|${baseMethod}`]
		: undefined;
	$: effectiveItems = items.map((item) => {
		const isPosManual = !!item.discountJustification;
		if (isPosManual) {
			return item;
		}
		const dynamicDiscount = contextDiscountMap?.[item.product._id];
		// Once recomputed for the typed address, the cart's own discount no longer applies: it may
		// come from a subscription or a list this address does not have.
		const discountPercentage =
			dynamicDiscount ?? (pricesForAddress ? undefined : item.discountPercentage);
		return discountPercentage !== undefined ? { ...item, discountPercentage } : item;
	});
	$: orderDeliveryFees = computeDeliveryFees(
		UNDERLYING_CURRENCY,
		country,
		items,
		data.deliveryFees
	);
	$: deliveryFeesToBill = offerDeliveryFees ? 0 : orderDeliveryFees;

	// Display delivery HT (not the raw TTC) so the breakdown sums up to Total.
	$: deliveryFeesVatRate = computeVatRate({
		productVatProfileId: data.deliveryFees.vatProfileId ?? undefined,
		vatProfiles: data.vatProfiles,
		bebopCountry: data.vatCountry,
		userCountry: isDigital ? digitalCountry : country,
		vatSingleCountry: data.vatSingleCountry,
		vatExempted: data.vatExempted
	});
	$: deliveryFeesToDisplay = data.deliveryFees.vatIncludedReference
		? extractVat(deliveryFeesToBill, deliveryFeesVatRate)
		: deliveryFeesToBill;

	$: isFreeOfCharge = addDiscount && discountType === 'percentage' && discountAmount === 100;

	$: possiblyOutOfBoundsDiscount =
		addDiscount && discountType
			? {
					type: discountType,
					amount: discountAmount
			  }
			: undefined;

	// A PoS operator may apply different discounts, such as on-site promotions or free delivery;
	// thus, the price info is computed from scratch to reflect the correct value.
	// Shared VAT config — duplicating it across 3 computePriceInfo calls causes drift bugs.
	// deliveryFees stays inline so contextual typing keeps the Currency literal.
	$: vatBaseConfig = {
		bebopCountry: data.vatCountry,
		deliveryFeesVatProfileId: data.deliveryFees.vatProfileId,
		deliveryFeesVatIncluded: data.deliveryFees.vatIncludedReference,
		freeProductUnits: pricesForAddress?.freeProductUnits ?? data.cart.freeProductUnits,
		userCountry: isDigital ? digitalCountry : country,
		vatExempted: data.vatExempted,
		vatNullOutsideSellerCountry: data.vatNullOutsideSellerCountry,
		vatSingleCountry: data.vatSingleCountry,
		vatProfiles: data.vatProfiles
	};
	// Without discount — for validation purposes
	$: priceInfoWithoutDiscount = computePriceInfo(items, {
		...vatBaseConfig,
		deliveryFees: { amount: deliveryFeesToBill, currency: UNDERLYING_CURRENCY },
		discount: undefined
	});
	// basePriceInfo: used by nothingToPay/paymentMethods filter (breaks reactive cycle)
	$: basePriceInfo = computePriceInfo(items, {
		...vatBaseConfig,
		deliveryFees: { amount: deliveryFeesToBill, currency: UNDERLYING_CURRENCY },
		discount: possiblyOutOfBoundsDiscount
	});
	// priceInfo: used for display with dynamic discount from payment method
	$: priceInfo = computePriceInfo(effectiveItems, {
		...vatBaseConfig,
		deliveryFees: { amount: deliveryFeesToBill, currency: UNDERLYING_CURRENCY },
		discount: possiblyOutOfBoundsDiscount
	});
	$: isDigital = items.every((item) => !item.product.shipping);

	$: tagBreakdown = (() => {
		if (!data.hasPosOptions || !data.reportingTags || !items || items.length === 0) {
			return [];
		}

		const reportingTagIds = new Set(data.reportingTags.map((tag) => tag._id));

		const itemsWithIndices = items.map((item, index) => ({ item, index }));

		const tagEntries = data.reportingTags
			.map((tag) => {
				const itemsWithTag = itemsWithIndices.filter(({ item }) =>
					item.product.tagIds?.includes(tag._id)
				);

				if (itemsWithTag.length === 0) {
					return null;
				}

				const totalWithVat = itemsWithTag.reduce((sum, { index }) => {
					const itemPriceInfo = priceInfo.perItem[index];
					const itemVatRate = priceInfo.vatRates[index];
					return sum + itemPriceInfo.amount * (1 + itemVatRate / 100);
				}, 0);

				return {
					tagName: tag.name,
					totalWithVat,
					currency: priceInfo.perItem[itemsWithTag[0].index].currency
				};
			})
			.filter((entry): entry is NonNullable<typeof entry> => entry !== null);

		const itemsWithoutReportingTags = itemsWithIndices.filter(
			({ item }) =>
				!item.product.tagIds || !item.product.tagIds.some((tagId) => reportingTagIds.has(tagId))
		);

		const otherEntry =
			itemsWithoutReportingTags.length > 0
				? [
						{
							tagName: null as null,
							totalWithVat: itemsWithoutReportingTags.reduce((sum, { index }) => {
								const itemPriceInfo = priceInfo.perItem[index];
								const itemVatRate = priceInfo.vatRates[index];
								return sum + itemPriceInfo.amount * (1 + itemVatRate / 100);
							}, 0),
							currency: priceInfo.perItem[itemsWithoutReportingTags[0].index].currency
						}
				  ]
				: [];

		return [...tagEntries, ...otherEntry];
	})();

	$: nothingToPay =
		isFreeOfCharge ||
		toCurrency(data.currencies.main, basePriceInfo.totalPriceWithVat, basePriceInfo.currency) <= 0;
	$: paymentMethods = nothingToPay
		? ['free']
		: data.paymentMethods.filter(
				(method) =>
					method !== 'free' &&
					(method === 'bitcoin'
						? toCurrency('SAT', basePriceInfo.partialPriceWithVat, basePriceInfo.currency) >=
						  MIN_SATOSHIS_FOR_BITCOIN_PAYMENT
						: true)
		  );
	$: isDiscountValid =
		isFreeOfCharge ||
		(discountType === 'fiat' &&
			(discountAmount <=
				toCurrency(
					data.currencies.main,
					priceInfoWithoutDiscount.totalPriceWithVat,
					UNDERLYING_CURRENCY
				) ||
				toCurrency(UNDERLYING_CURRENCY, discountAmount, data.currencies.main) <=
					priceInfoWithoutDiscount.totalPriceWithVat)) ||
		(discountType === 'percentage' && discountAmount <= 100);
	let showBillingInfo = false;
	let isProfessionalOrder = false;
	let changePaymentTimeOut = false;
	$: physicalCartCanBeOrdered =
		!!data.physicalCartMinAmount && !isDigital
			? priceInfo.partialPriceWithVat >=
			  toCurrency(priceInfo.currency, data.physicalCartMinAmount, data.currencies.main)
			: true;

	function handleOfferDeliveryFeesChange(e: Event) {
		const element = e.target as HTMLInputElement;
		if (element.checked) {
			setTimeout(() => {
				document.getElementById('reasonOfferDeliveryFees')?.focus();
			}, 100);
		}
	}
</script>

<main class="mx-auto max-w-7xl py-10 px-6 body-mainPlan">
	{#if data.cmsCheckoutTop && data.cmsCheckoutTopData}
		<CmsDesign
			challenges={data.cmsCheckoutTopData.challenges}
			tokens={data.cmsCheckoutTopData.tokens}
			sliders={data.cmsCheckoutTopData.sliders}
			products={data.cmsCheckoutTopData.products}
			pictures={data.cmsCheckoutTopData.pictures}
			tags={data.cmsCheckoutTopData.tags}
			digitalFiles={data.cmsCheckoutTopData.digitalFiles}
			hasPosOptions={data.hasPosOptions}
			specifications={data.cmsCheckoutTopData.specifications}
			contactForms={data.cmsCheckoutTopData.contactForms}
			pageName={data.cmsCheckoutTop.title}
			websiteLink={data.websiteLink}
			brandName={data.brandName}
			sessionEmail={data.email}
			countdowns={data.cmsCheckoutTopData.countdowns}
			galleries={data.cmsCheckoutTopData.galleries}
			leaderboards={data.cmsCheckoutTopData.leaderboards}
			schedules={data.cmsCheckoutTopData.schedules}
			class={data.hideCmsZonesOnMobile ? 'prose max-w-full hidden lg:contents' : 'prose max-w-full'}
		/>
	{/if}
	<div
		class="w-full rounded-xl body-mainPlan border-gray-300 lg:p-6 p-2 lg:grid gap-4 lg:gap-2 lg:grid-cols-3 sm:flex-wrap"
	>
		<form id="checkout" method="post" class="col-span-2 flex gap-4 flex-col" on:submit={checkForm}>
			<h1 class="page-title body-title">{t('checkout.title')}</h1>
			{#if form?.paymentGenerationFailed}
				<div class="alert-error">
					{t('checkout.paymentGenerationFailed')}
				</div>
			{/if}
			{#if form?.paymentTimeoutOutOfRange}
				<div class="alert-error">
					{t('checkout.paymentTimeoutOutOfRange')}
				</div>
			{/if}
			{#if form?.cartAlreadyCheckedOut}
				<div class="alert-error">
					{t('checkout.cartAlreadyCheckedOut')}
				</div>
			{/if}
			{#if form?.subscriptionAtTill}
				<div class="alert-error">
					{t('checkout.subscriptionAtTill')}
				</div>
			{/if}
			{#if form?.notOnList}
				<div class="alert-error">
					{t('cart.error.NOT_WHITELISTED')}
				</div>
			{/if}
			<input type="hidden" name="cartId" value={data.cartId} />
			<section class="gap-4 flex flex-col sm:grid sm:grid-cols-6">
				<h2 class="font-light text-2xl col-span-6">{t('checkout.shipmentInfo')}</h2>
				{#if isDigital}
					<p class="col-span-6">
						{t('checkout.digitalNoShippingNeeded')}
					</p>
				{:else}
					<label class="form-label col-span-3">
						{t('address.firstName')}
						<input
							type="text"
							class="form-input"
							name="shipping.firstName"
							autocomplete="given-name"
							required={!data.hasPosOptions}
							value={data.personalInfoConnected?.firstName ??
								(data.hasPosOptions && data.shopInformation?.businessName
									? data.shopInformation.businessName
									: '') ??
								''}
						/>
					</label>

					<label class="form-label col-span-3">
						{t('address.lastName')}
						<input
							type="text"
							class="form-input"
							name="shipping.lastName"
							autocomplete="family-name"
							required={!data.hasPosOptions}
							value={data.personalInfoConnected?.lastName ?? ''}
						/>
					</label>

					<label class="form-label col-span-6">
						{t('address.address')}
						<input
							type="text"
							class="form-input"
							autocomplete="street-address"
							name="shipping.address"
							required={!data.hasPosOptions}
							value={data.personalInfoConnected?.address?.street ??
								(data.hasPosOptions && data.shopInformation?.address?.street
									? data.shopInformation.address.street
									: '') ??
								''}
						/>
					</label>

					<label class="form-label col-span-3">
						{t('address.country')}
						<select name="shipping.country" class="form-input" required bind:value={country}>
							{#each sortedCountryCodes() as code}
								<option value={code}>{countryName(code)}</option>
							{/each}
						</select>
					</label>

					<label class="form-label col-span-3">
						{t('address.state')}

						<input
							type="text"
							name="shipping.state"
							class="form-input"
							value={data.personalInfoConnected?.address?.state ??
								(data.hasPosOptions && data.shopInformation?.address?.state
									? data.shopInformation.address.state
									: '') ??
								''}
						/>
					</label>
					<label class="form-label col-span-3">
						{t('address.city')}

						<input
							type="text"
							name="shipping.city"
							class="form-input"
							value={data.personalInfoConnected?.address?.city ??
								(data.hasPosOptions && data.shopInformation?.address?.city
									? data.shopInformation.address.city
									: '') ??
								''}
							required={!data.hasPosOptions}
						/>
					</label>
					<label class="form-label col-span-3">
						{t('address.zipCode')}

						<input
							type="text"
							name="shipping.zip"
							class="form-input"
							value={data.personalInfoConnected?.address?.zip ??
								(data.hasPosOptions && data.shopInformation?.address?.zip
									? data.shopInformation.address.zip
									: '') ??
								''}
							required={!data.hasPosOptions}
							autocomplete="postal-code"
						/>
					</label>
					<label class="form-label col-span-6">
						{t('address.phone')}
						<input
							type="tel"
							name="shipping.phone"
							class="form-input"
							value={data.hasPosOptions && data.shopInformation?.contact?.phone
								? data.shopInformation.contact.phone
								: ''}
						/>
					</label>
					<p class="col-span-6">
						{t('address.phoneDisclaimer')}
					</p>
					<p class="col-span-6">
						{t('address.phoneCode')}
					</p>

					<label class="col-span-6 checkbox-label">
						<input
							type="checkbox"
							class="form-checkbox"
							form="checkout"
							bind:checked={showBillingInfo}
						/>
						{t('checkout.differentBillingAddress')}
					</label>
				{/if}
				{#if !data.noProBilling}
					<label class="col-span-6 checkbox-label">
						<input
							type="checkbox"
							class="form-checkbox"
							form="checkout"
							name="billing.isCompany"
							bind:checked={isProfessionalOrder}
						/>
						{t('checkout.isProBilling')}
					</label>
				{/if}
				{#if canOfferDeliveryFees && !isDigital}
					<label class="col-span-6 checkbox-label">
						<input
							type="checkbox"
							class="form-checkbox"
							form="checkout"
							name="onLocation"
							bind:checked={orderFullyPaidOnLocation}
						/>
						{t('checkout.onLocation')}
					</label>
				{/if}
			</section>

			{#if showBillingInfo || (isDigital && data.isBillingAddressMandatory) || isProfessionalOrder}
				<section class="gap-4 flex flex-col sm:grid sm:grid-cols-6">
					<h2 class="font-light text-2xl col-span-6">{t('checkout.billingInfo')}</h2>

					<label class="form-label col-span-3">
						{t('address.firstName')}
						<input
							type="text"
							class="form-input"
							name="billing.firstName"
							autocomplete="given-name"
							value={data.personalInfoConnected?.firstName ?? ''}
							required={!isProfessionalOrder}
						/>
					</label>

					<label class="form-label col-span-3">
						{t('address.lastName')}
						<input
							type="text"
							class="form-input"
							name="billing.lastName"
							autocomplete="family-name"
							value={data.personalInfoConnected?.lastName ?? ''}
							required={!isProfessionalOrder}
						/>
					</label>

					<label class="form-label col-span-6">
						{t('address.address')}
						<input
							type="text"
							class="form-input"
							autocomplete="street-address"
							name="billing.address"
							value={data.personalInfoConnected.address?.street ?? ''}
							required
						/>
					</label>

					<label class="form-label col-span-3">
						{t('address.country')}
						<select name="billing.country" class="form-input" required bind:value={billingCountry}>
							{#each sortedCountryCodes() as code}
								<option value={code}>{countryName(code)}</option>
							{/each}
						</select>
					</label>

					<label class="form-label col-span-3">
						{t('address.state')}

						<input
							type="text"
							name="billing.state"
							class="form-input"
							value={data.personalInfoConnected.address?.state ?? ''}
						/>
					</label>
					<label class="form-label col-span-3">
						{t('address.city')}

						<input
							type="text"
							name="billing.city"
							class="form-input"
							value={data.personalInfoConnected.address?.city ?? ''}
							required
						/>
					</label>
					<label class="form-label col-span-3">
						{t('address.zipCode')}

						<input
							type="text"
							name="billing.zip"
							class="form-input"
							value={data.personalInfoConnected.address?.zip ?? ''}
							required
							autocomplete="postal-code"
						/>
					</label>
					{#if isProfessionalOrder}
						<label class="form-label col-span-3">
							{t('address.companyName')}
							<input type="text" class="form-input" name="billing.companyName" />
						</label>

						<label class="form-label col-span-3">
							{t('address.vatNumber')}
							<input type="text" class="form-input" name="billing.vatNumber" />
						</label>
					{/if}
				</section>
			{/if}

			<section class="gap-4 flex flex-col">
				<h2 class="font-light text-2xl">{t('checkout.payment.title')}</h2>

				{#if data.hasPosOptions}
					<label class="checkbox-label">
						<input
							type="checkbox"
							name="multiplePaymentMethods"
							class="form-checkbox"
							bind:checked={multiplePaymentMethods}
						/>
						{t('checkout.multiplePaymentMethods')}
					</label>
				{/if}

				{#if multiplePaymentMethods}
					<p>{t('checkout.multiplePaymentMethodsHelpText')}</p>
				{:else}
					<label class="form-label col-span-6">
						{t('checkout.payment.method')}

						<div class="flex flex-col gap-1">
							<select
								name="paymentMethod"
								class="form-input"
								bind:value={paymentMethod}
								disabled={paymentOptions.length === 0}
								required
							>
								{#each paymentOptions as option}
									<option value={option.value}>
										{option.label}
									</option>
								{/each}
							</select>
							{#if paymentOptions.length === 0}
								<p class="text-red-400">{t('checkout.paymentMethod.unavailable')}</p>
							{/if}
						</div>
					</label>
					{#if baseMethod === 'point-of-sale' && data.posSubtypes?.length}
						<label class="form-label col-span-6">
							<span>Payment Type</span>
							<select name="posSubtype" class="form-input" required>
								{#each data.posSubtypes as subtype}
									<option value={subtype.slug}>
										{subtype.name}
									</option>
								{/each}
							</select>
						</label>
					{/if}
				{/if}
				{#if data.hasPosOptions && baseMethod !== 'point-of-sale' && baseMethod !== 'bank-transfer'}
					<label class="checkbox-label">
						<input
							type="checkbox"
							name="changePaymentTimeOut"
							class="form-checkbox"
							bind:checked={changePaymentTimeOut}
						/>
						{t('checkout.changePaymentExpiration')}
					</label>
					<label class="form-label col-span-6">
						<div class="grid grid-cols-1 sm:grid-cols-2 gap-4 items-center">
							<input
								type="number"
								name="paymentTimeOut"
								class="form-input"
								min="1"
								value={data.desiredPaymentTimeout}
								disabled={!changePaymentTimeOut}
								required={changePaymentTimeOut}
								on:invalid={(event) =>
									event.currentTarget.setCustomValidity(t('checkout.paymentTimeoutOutOfRange'))}
								on:input={(event) => event.currentTarget.setCustomValidity('')}
							/>
						</div>
					</label>
				{/if}
			</section>

			<section class="gap-4 flex flex-col">
				<h2 class="font-light text-2xl">{t('checkout.notifications.title')}</h2>
				<p>
					{t('checkout.notifications.message')}
				</p>

				{#each feedItems as { key, label }}
					<article class="rounded border border-gray-300 overflow-hidden flex flex-col">
						<div class="pl-4 py-2 body-mainPlan border-b border-gray-300 text-base font-light">
							{label}
						</div>
						<div class="p-4 flex flex-col gap-3">
							<NotificationAddressInput
								modes={contactModes}
								name="{key}Address"
								bind:value={addresses[key]}
								required={key === 'paymentStatus' && !data.hasPosOptions}
							/>
						</div>
						{#if data.displayNewsletterCommercialProspection}
							<div class="p-4 flex flex-col gap-3">
								<label class="checkbox-label col-span-3">
									<input
										class="form-checkbox"
										type="checkbox"
										checked={data.personalInfoConnected?.newsletter?.seller ?? false}
										name="newsletter.seller"
									/>
									{t('newsletter.allowSellerContact')}
								</label>
								<label class="checkbox-label col-span-3">
									<input
										class="form-checkbox"
										type="checkbox"
										checked={data.personalInfoConnected?.newsletter?.partner ?? false}
										name="newsletter.partner"
									/>
									{t('newsletter.allowPartnerContact')}
								</label>
							</div>
						{/if}
					</article>
				{/each}
			</section>
			{#if data.checkoutFields?.length}
				<section class="gap-4 flex flex-col">
					<article class="rounded border border-gray-300 overflow-hidden flex flex-col">
						<div class="pl-4 py-2 body-mainPlan border-b border-gray-300 text-xl font-light">
							{t('checkout.additionalFields.title')}
						</div>
						<div class="p-4 flex flex-col gap-4">
							{#each data.checkoutFields as field (field.slug)}
								<CheckoutFieldInput {field} />
							{/each}
						</div>
					</article>
				</section>
			{/if}
			<section class="gap-4 flex flex-col">
				<article class="rounded border border-gray-300 overflow-hidden flex flex-col">
					<div class="pl-4 py-2 body-mainPlan border-b border-gray-300 text-xl font-light">
						{t('checkout.note.title')}
					</div>
					{#if data.hasPosOptions}
						<div class="p-4 flex flex-col gap-3">
							<label class="form-label text-xl">
								{t('checkout.receiptNote.label')}
								<textarea name="receiptNoteContent" cols="30" rows="2" class="form-input"
								></textarea>
							</label>
						</div>{/if}
					<div class="p-4 flex flex-col gap-3">
						<label class="form-label text-xl">
							{t('checkout.note.label')}

							<textarea name="noteContent" cols="30" rows="2" class="form-input"></textarea>
						</label>
					</div>
				</article>
			</section>
		</form>
		<div class="w-full md:w-auto mt-6">
			<article
				class="rounded sticky top-4 md:-mr-2 md:-mt-2 p-3 border border-gray-300 flex flex-col overflow-hidden gap-1"
			>
				<div class="flex justify-between">
					<a href="/cart" class="body-hyperlink hover:underline"
						>&lt;&lt;{t('checkout.backToCart')}</a
					>
					<p>{t('checkout.numProducts', { count: data.cart.items.length ?? 0 })}</p>
				</div>
				{#each effectiveItems as item, i}
					{@const price = priceInfo.perItem[i]}
					<form
						method="POST"
						class="flex flex-col mt-2"
						use:enhance={({ action }) => {
							if (action.searchParams.has('/increase')) {
								item.quantity++;
							} else if (action.searchParams.has('/decrease')) {
								item.quantity--;
							} else if (action.searchParams.has('/remove')) {
								item.quantity = 0;
							}
							actionCount++;
							let currentActionCount = actionCount;

							return async ({ result }) => {
								if (actionCount === currentActionCount) {
									if (result.type === 'redirect') {
										// Invalidate all to remove 0-quantity items
										await goto(result.location, { noScroll: true, invalidateAll: true });
										return;
									}
									await applyAction(result);
								}
							};
						}}
					>
						{#if item.depositPercentage ?? undefined !== undefined}
							<input type="hidden" name="depositPercentage" value={item.depositPercentage} />
						{/if}
						<a href="/product/{item.product._id}">
							<h3 class="text-base">
								{productLabelWithVariations(
									item.product,
									item.chosenVariations
								)}{#if item.quantity > 1 && !item.product.bookingSpec}<span
										class="text-gray-500 ml-1">× {item.quantity}</span
									>{/if}
							</h3>
						</a>

						{#if item.product.type === 'subscription' && item.product.subscriptionDuration}
							<SubscriptionDurationLabel
								duration={item.product.subscriptionDuration}
								class="mb-1"
							/>
						{/if}

						<div class="flex flex-row gap-2">
							<a
								href="/product/{item.product._id}"
								class="w-[50px] h-[50px] min-w-[50px] min-h-[50px] rounded flex items-center"
							>
								{#if item.picture}
									<Picture
										picture={item.picture}
										class="mx-auto rounded h-full object-contain"
										sizes="50px"
									/>
								{/if}
							</a>
							<div class="flex flex-col">
								<div class="flex flex-wrap mb-1 gap-3">
									<ProductType
										product={item.product}
										class="text-sm hidden"
										hasDigitalFiles={item.digitalFilesCount > 0}
										depositPercentage={item.depositPercentage}
									/>
								</div>
								{#if item.product.bookingSpec && item.booking}
									<p>
										{#if item.booking.bookedDates?.length}
											{formatBookedDates(item.booking.bookedDates)}
										{:else}
											{Intl.DateTimeFormat($locale, {
												year: 'numeric',
												month: 'short',
												day: 'numeric',
												hour: '2-digit',
												minute: '2-digit'
											}).formatRange(item.booking.start, item.booking.end)}
										{/if}
									</p>
								{/if}
							</div>

							<div class="flex flex-col ml-auto items-end justify-center">
								{#if item.discountPercentage}
									<div class="flex gap-2 items-center">
										<PriceTag
											class="text-lg truncate line-through text-gray-500"
											amount={(price.amountWithoutDiscount * (item.depositPercentage ?? 100)) / 100}
											currency={price.currency}
											main
										/>
										<span class="bg-red-500 text-white text-xs font-bold px-2 py-0.5 rounded">
											-{Number.isInteger(item.discountPercentage)
												? item.discountPercentage
												: item.discountPercentage.toFixed(1)}%
										</span>
									</div>
								{/if}
								<PriceTag
									class="text-2xl truncate"
									amount={(price.amount * (item.depositPercentage ?? 100)) / 100}
									currency={price.currency}
									main
									>{item.depositPercentage
										? `(${(item.depositPercentage / 100).toLocaleString($locale, {
												style: 'percent'
										  })})`
										: ''}</PriceTag
								>
								<PriceTag
									amount={(price.amount * (item.depositPercentage ?? 100)) / 100}
									currency={price.currency}
									class="text-base truncate"
									secondary
								/>
							</div>
						</div>
					</form>

					<div class="border-b border-gray-300 col-span-4"></div>
				{/each}

				{#if deliveryFeesToBill}
					<div class="flex justify-between items-center">
						<h3 class="text-base">{t('checkout.deliveryFees')}</h3>
						<div class="flex flex-col ml-auto items-end justify-center">
							<PriceTag
								class="text-2xl truncate"
								amount={deliveryFeesToDisplay}
								currency={UNDERLYING_CURRENCY}
								main
							/>
							<PriceTag
								amount={deliveryFeesToDisplay}
								currency={UNDERLYING_CURRENCY}
								class="text-base truncate"
								secondary
							/>
						</div>
					</div>
					<div class="border-b border-gray-300 col-span-4"></div>
				{:else if isNaN(deliveryFeesToBill)}
					<div class="alert-error mt-3">
						{t('checkout.noDeliveryInCountry')}
					</div>
				{/if}

				{#if !isDigital && priceInfo.physicalVatAtCustoms}
					<div class="flex justify-between items-center">
						<div class="flex flex-col">
							<h3 class="text-base flex flex-row gap-2 items-center">
								{t('product.vatExcluded')}
								<div title={t('cart.vatNullOutsideSellerCountry')}>
									<IconInfo class="cursor-pointer" />
								</div>
							</h3>
						</div>
					</div>
				{/if}

				{#each priceInfo.vat as vat}
					<div class="flex justify-between items-center">
						<div class="flex flex-col">
							<h3 class="text-base flex flex-row gap-2 items-center">
								{t('cart.vat')} ({vat.rate}%)
								<div
									title="{t('cart.vatRate', {
										country: countryName(vat.country)
									})}. {priceInfo.singleVatCountry
										? t('cart.vatSellerCountry')
										: !isDigital
										? `${t('checkout.vatShippingAddress')}`
										: `${t('cart.vatIpCountryText', { link: 'https://lite.ip2location.com' })}`}"
								>
									<IconInfo class="cursor-pointer" />
								</div>
							</h3>
						</div>

						<div class="flex flex-col ml-auto items-end justify-center">
							<PriceTag
								class="text-2xl truncate"
								amount={vat.partialPrice.amount}
								currency={vat.partialPrice.currency}
								main
							/>
							<PriceTag
								amount={vat.partialPrice.amount}
								currency={vat.partialPrice.currency}
								class="text-base truncate"
								secondary
							/>
						</div>
					</div>
					<div class="border-b border-gray-300 col-span-4"></div>
				{/each}

				<span class="py-1"></span>

				<div class="-mx-3 p-3 flex flex-col">
					<div class="flex justify-between">
						<span class="text-xl">{t('cart.total')}</span>
						<PriceTag
							class="text-2xl"
							amount={priceInfo.partialPriceWithVat}
							currency={UNDERLYING_CURRENCY}
							main
						/>
					</div>
					<PriceTag
						class="self-end"
						amount={priceInfo.partialPriceWithVat}
						currency={UNDERLYING_CURRENCY}
						secondary
					/>
				</div>
				{#if priceInfo.totalPriceWithVat !== priceInfo.partialPriceWithVat}
					<div class="-mx-3 p-3 flex flex-col">
						<div class="flex justify-between">
							<span class="text-xl flex gap-1 items-center flex-wrap"
								>{t('cart.remaining')}<span title={t('cart.remainingHelpText')}>
									<IconInfo class="cursor-pointer" />
								</span></span
							>
							<PriceTag
								class="text-2xl"
								amount={priceInfo.totalPriceWithVat - priceInfo.partialPriceWithVat}
								currency={priceInfo.currency}
								main
							/>
						</div>
						<PriceTag
							class="self-end"
							amount={priceInfo.totalPriceWithVat - priceInfo.partialPriceWithVat}
							currency={priceInfo.currency}
							secondary
						/>
					</div>
				{/if}

				<label class="checkbox-label">
					<input
						type="checkbox"
						class="form-checkbox"
						name="teecees"
						form="checkout"
						required
						checked={data.hasPosOptions && data.posPrefillTermOfUse}
					/>
					<span>
						<Trans key="checkout.tosAgree"
							><a
								href="/terms"
								target="_blank"
								class="body-hyperlink hover:underline"
								slot="0"
								let:translation
							>
								{translation}
							</a></Trans
						>
					</span>
				</label>

				{#if data.collectIPOnDeliverylessOrders && isDigital}
					<label class="checkbox-label">
						<input
							type="checkbox"
							class="form-checkbox"
							name="allowCollectIP"
							form="checkout"
							required
						/>
						<span>
							<Trans key="checkout.agreeIpCollect"
								><a
									href="/why-collect-ip"
									target="_blank"
									class="body-hyperlink hover:underline"
									slot="0"
									let:translation>{translation}</a
								></Trans
							>
						</span>
					</label>
				{/if}
				{#if priceInfo.totalPriceWithVat !== priceInfo.partialPriceWithVat}
					<label class="checkbox-label">
						<input
							type="checkbox"
							class="form-checkbox"
							name="isOnlyDeposit"
							form="checkout"
							required
						/>
						<span>
							<Trans key="checkout.agreeOnlyDeposit"
								><a
									href="/why-pay-remainder"
									target="_blank"
									class="body-hyperlink hover:underline"
									slot="0"
									let:translation>{translation}</a
								></Trans
							>
						</span>
					</label>
				{/if}
				{#if data.vatCountry !== country && priceInfo.physicalVatAtCustoms && !isDigital}
					<label class="checkbox-label">
						<input
							type="checkbox"
							class="form-checkbox"
							name="isVATNullForeigner"
							form="checkout"
							required
						/>

						<span>
							<Trans key="checkout.agreeNullVatForeigner"
								><a
									href="/why-vat-customs"
									target="_blank"
									class="body-hyperlink hover:underline"
									slot="0"
									let:translation>{translation}</a
								></Trans
							>
						</span>
					</label>
				{/if}

				{#if data.hasPosOptions}
					{#if !data.vatExempted}
						<label class="checkbox-label">
							<input
								type="checkbox"
								class="form-checkbox"
								bind:checked={isFreeVat}
								name="isFreeVat"
								form="checkout"
							/>
							<span>
								<Trans key="pos.vatFree"
									><a
										href="/terms"
										target="_blank"
										class="body-hyperlink hover:underline"
										slot="0"
										let:translation
									>
										{translation}
									</a></Trans
								>
							</span>
						</label>

						{#if isFreeVat}
							<label class="form-label col-span-3">
								{t('pos.vatFreeReason')}:
								<input
									type="text"
									class="form-input"
									form="checkout"
									name="reasonFreeVat"
									required
								/>
							</label>
						{/if}
					{/if}
					<label class="checkbox-label">
						<input
							type="checkbox"
							class="form-checkbox"
							bind:checked={addDiscount}
							name="addDiscount"
							form="checkout"
						/>
						<span>
							<Trans key="pos.applyGiftDiscount">
								<a
									href="/gift-discount"
									target="_blank"
									class="body-hyperlink hover:underline"
									slot="0"
									let:translation
								>
									{translation}
								</a>
							</Trans>
						</span>
					</label>

					{#if addDiscount}
						<input
							type="number"
							class="form-input"
							name="discountAmount"
							placeholder="Ex: 10"
							form="checkout"
							step="any"
							bind:value={discountAmount}
							min="0"
							max={discountType === 'percentage' ? 100 : undefined}
							required
						/>

						<select
							name="discountType"
							bind:value={discountType}
							class="form-input"
							form="checkout"
							required
						>
							<option value="fiat">{data.currencies.main}</option>
							<option value="percentage">%</option>
						</select>

						{#if discountAmount && !isDiscountValid}
							<p class="text-sm text-red-600">{t('pos.invalidDiscount')}</p>
						{/if}
						<label class="checkbox-labe col-span-3">
							<input
								type="checkbox"
								class="form-checkbox"
								form="checkout"
								name="offerOrder"
								bind:checked={offerOrder}
							/>
							{t('pos.offerOrder')}
						</label>
						<label class="form-label col-span-3">
							{t('pos.discountJustification')}
							<input
								type="text"
								class="form-input"
								form="checkout"
								name="discountJustification"
								required
							/>
						</label>
					{/if}
					{#if canOfferDeliveryFees && orderDeliveryFees}
						{@const displayToTheUser = !orderFullyPaidOnLocation}
						<label class="checkbox-label" style={displayToTheUser ? '' : 'display: none;'}>
							<input
								type="checkbox"
								class="form-checkbox"
								name="offerDeliveryFees"
								form="checkout"
								bind:checked={offerDeliveryFees}
								on:change={handleOfferDeliveryFeesChange}
							/>
							{t('pos.offerDeliveryFees')}
						</label>
						{#if orderDeliveryFees !== deliveryFeesToBill}
							<label class="form-label col-span-3" style={displayToTheUser ? '' : 'display: none;'}>
								{t('pos.discountJustification')}
								<input
									id="reasonOfferDeliveryFees"
									type="text"
									class="form-input"
									form="checkout"
									name="reasonOfferDeliveryFees"
									required
									value={orderFullyPaidOnLocation ? t('checkout.reasonOfferFeesDefault') : ''}
								/></label
							>
						{/if}
					{/if}
				{/if}

				{#if tagBreakdown.length > 0}
					<div class="-mx-3 p-3 flex flex-col gap-2 border-t border-gray-300 mt-2">
						<h3 class="text-base font-medium">{t('pos.split.includingVatIncluded')}</h3>
						{#each tagBreakdown as tag}
							<div class="flex justify-between items-center">
								<span class="text-sm">
									{#if tag.tagName === null}
										{t('pos.split.otherProducts')}
									{:else}
										{t('pos.split.tagProducts', { name: tag.tagName })}
									{/if}
								</span>
								<PriceTag
									amount={tag.totalWithVat}
									currency={tag.currency}
									main
									class="text-base"
								/>
							</div>
						{/each}
					</div>
				{/if}

				<input
					type="submit"
					class="btn body-cta body-mainCTA btn-xl -mx-1 -mb-1 mt-1"
					value={t('checkout.cta.submit')}
					form="checkout"
					disabled={isNaN(deliveryFeesToBill) ||
						(addDiscount && !isDiscountValid) ||
						submitting ||
						!physicalCartCanBeOrdered}
				/>
			</article>
		</div>
	</div>
	{#if data.cmsCheckoutBottom && data.cmsCheckoutBottomData}
		<CmsDesign
			challenges={data.cmsCheckoutBottomData.challenges}
			tokens={data.cmsCheckoutBottomData.tokens}
			sliders={data.cmsCheckoutBottomData.sliders}
			products={data.cmsCheckoutBottomData.products}
			pictures={data.cmsCheckoutBottomData.pictures}
			tags={data.cmsCheckoutBottomData.tags}
			digitalFiles={data.cmsCheckoutBottomData.digitalFiles}
			hasPosOptions={data.hasPosOptions}
			specifications={data.cmsCheckoutBottomData.specifications}
			contactForms={data.cmsCheckoutBottomData.contactForms}
			pageName={data.cmsCheckoutBottom.title}
			websiteLink={data.websiteLink}
			brandName={data.brandName}
			sessionEmail={data.email}
			countdowns={data.cmsCheckoutBottomData.countdowns}
			galleries={data.cmsCheckoutBottomData.galleries}
			leaderboards={data.cmsCheckoutBottomData.leaderboards}
			schedules={data.cmsCheckoutBottomData.schedules}
			class={data.hideCmsZonesOnMobile ? 'prose max-w-full hidden lg:contents' : 'prose max-w-full'}
		/>
	{/if}
</main>
