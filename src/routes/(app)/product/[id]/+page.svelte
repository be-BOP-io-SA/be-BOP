<script lang="ts">
	import { page } from '$app/stores';
	import { renderMarkdown } from '$lib/utils/markdown';
	import { safeHref } from '$lib/utils/safeUrl';
	import Picture from '$lib/components/Picture.svelte';
	import PriceTag from '$lib/components/PriceTag.svelte';
	import DiscountBadge from '$lib/components/DiscountBadge.svelte';
	import SubscriptionDurationLabel from '$lib/components/SubscriptionDurationLabel.svelte';
	import PriceCalendarModal from '$lib/components/PriceCalendarModal.svelte';
	import { applyAction, enhance } from '$app/forms';
	import IconInfo from '$lib/components/icons/IconInfo.svelte';
	import { productAddedToCart } from '$lib/stores/productAddedToCart';
	import { invalidate, invalidateAll } from '$app/navigation';
	import { UrlDependency } from '$lib/types/UrlDependency';
	import {
		DEFAULT_MAX_QUANTITY_PER_ORDER,
		isPreorder as isPreorderFn,
		oneMaxPerLine,
		productPriceWithVariations
	} from '$lib/types/Product';
	import { CUSTOMER_ROLE_ID } from '$lib/types/User';
	import { toCurrency } from '$lib/utils/toCurrency';
	import {
		addDays,
		addMinutes,
		differenceInDays,
		differenceInMinutes,
		eachDayOfInterval,
		format,
		formatDistance,
		isSameDay,
		startOfDay,
		subMinutes
	} from 'date-fns';
	import { useI18n } from '$lib/i18n';
	import { cartErrorKey } from '$lib/cartErrorKey';
	import CartErrorText from '$lib/components/CartErrorText.svelte';
	import CmsDesign from '$lib/components/CmsDesign.svelte';
	import {
		FRACTION_DIGITS_PER_CURRENCY,
		CURRENCY_UNIT,
		computePriceForDisplay
	} from '$lib/types/Currency.js';
	import { serializeSchema } from '$lib/utils/jsonLd.js';
	import type { Product as SchemaOrgProduct, WithContext } from 'schema-dts';
	import ScheduleWidgetCalendar from '$lib/components/ScheduleWidget/ScheduleWidgetCalendar.svelte';
	import { productToScheduleId, dayList } from '$lib/types/Schedule.js';
	import { toZonedTime } from 'date-fns-tz';
	import { RangeList } from '$lib/utils/range-list.js';
	import { vatMultiplier } from '$lib/utils/vat';
	import { formatBookedDates } from '$lib/utils/formatBookedDates';
	import {
		isSameDayInShopTz,
		sameDayBookingStatus,
		toShopTzCalendarDayInstant
	} from '$lib/utils/sameDayBooking';

	let showPriceCalendar = false;
	// The price calendar is meaningless for products without a fixed catalogue price.
	$: priceCalendarEnabled =
		!data.product.payWhatYouWant && !data.product.free && !data.product.bookingSpec;
	$: isEmployee = !!data.roleId && data.roleId !== CUSTOMER_ROLE_ID;
	// All users can see price history (law compliance); only staff see the average-paid tab.
	$: priceCalendarVisible = priceCalendarEnabled && data.priceHistoryEnabled !== false;
	function openPriceCalendar() {
		if (priceCalendarVisible) {
			showPriceCalendar = true;
		}
	}

	const FULL_DAY_MINUTES = 1440;

	export let data;

	let quantity = 1;
	let loading = false;
	let errorMessage = '';
	/** A refusal the cart explains in the customer's language, rather than `errorMessage` */
	let errorKey = '';
	let errorParams: Record<string, string | number> = {};
	let currentTime = Date.now();
	const is24HourSlotInit = data.product.bookingSpec?.slotMinutes === FULL_DAY_MINUTES;

	// Computed up front (not reactive) because the day-finder below relies on it via
	// computeDurations()/computeFreeIntervals() during script initialisation. The cutoff
	// transition mid-session is intentionally left to the server: a stale tab past the cutoff
	// will get a typed cartError when the visitor submits, displayed inline via the existing
	// red banner.
	const sameDayBlockedReason = data.product.bookingSpec
		? sameDayBookingStatus(data.product.bookingSpec)
		: null;

	function findFirstAvailableDate(evts: Array<{ beginsAt: Date; endsAt?: Date }>): Date | null {
		const searchStart = startOfDay(is24HourSlotInit ? new Date() : addDays(new Date(), 1));
		return (
			eachDayOfInterval({ start: searchStart, end: addDays(searchStart, 60) }).find(
				(day) => computeDurations(day, evts).length > 0
			) ?? null
		);
	}

	// Cart-aware: a slot already in the customer's cart counts as occupied here too, so the
	// preselection does not land on a day the customer just blocked themselves.
	const initialEvents = mergeScheduledAndCartEvents(data.scheduleEvents, data.cart);
	const initialDate: Date | null = findFirstAvailableDate(initialEvents);
	let selectedDate: Date | null = initialDate;
	let selectedEndDate: Date | null = is24HourSlotInit ? initialDate : null;
	let time = '';
	let durationMinutes = data.product.bookingSpec?.slotMinutes || 0;
	const { t, te, locale, formatDistanceLocale } = useI18n();

	$: is24HourSlot = data.product.bookingSpec?.slotMinutes === FULL_DAY_MINUTES;

	function getAvailableDatesInRange(
		start: Date,
		end: Date | null,
		evts: Array<{ beginsAt: Date; endsAt?: Date }>
	): Date[] {
		return eachDayOfInterval({ start: startOfDay(start), end: startOfDay(end ?? start) }).filter(
			(date) => computeDurations(date, evts).length > 0
		);
	}

	$: availableDatesInRange =
		is24HourSlot && selectedDate
			? getAvailableDatesInRange(selectedDate, selectedEndDate, events)
			: [];

	$: if (is24HourSlot && selectedDate && data.product.bookingSpec) {
		durationMinutes = availableDatesInRange.length * data.product.bookingSpec.slotMinutes;
		// Encode the picked day as shop-tz midnight so the server reads the same calendar day
		// the visitor saw on the calendar, regardless of the browser timezone.
		time = toShopTzCalendarDayInstant(
			selectedDate,
			data.product.bookingSpec.schedule.timezone
		).toISOString();
	}

	$: selectedRangeDays =
		selectedDate && selectedEndDate ? differenceInDays(selectedEndDate, selectedDate) + 1 : 1;

	function mergeScheduledAndCartEvents(
		scheduledEvents: typeof data.scheduleEvents,
		cart: typeof data.cart
	) {
		return [
			...scheduledEvents,
			...cart.items
				.filter((item) => item.product._id === data.product._id && item.booking)
				.flatMap((item) =>
					item.booking?.bookedDates?.length
						? item.booking.bookedDates.map((date) => ({
								beginsAt: date,
								endsAt: addDays(date, 1)
						  }))
						: item.booking
						? [{ beginsAt: item.booking.start, endsAt: item.booking.end }]
						: []
				)
		].sort((a, b) => a.beginsAt.getTime() - b.beginsAt.getTime());
	}

	$: events = mergeScheduledAndCartEvents(data.scheduleEvents, data.cart);

	$: durations = selectedDate ? computeDurations(selectedDate, events) : [];
	$: times = selectedDate ? computeTimes(selectedDate, durationMinutes, events) : [];

	// For hourly slots, clamp duration to max available. Skip for 24h slots (range-based duration)
	$: if (
		!is24HourSlot &&
		durations.length &&
		durationMinutes > durations[durations.length - 1].duration
	) {
		durationMinutes = durations[durations.length - 1].duration;
	}
	$: if (times.length && !times.some((t) => t.date === time)) {
		time = times[0].date;
	}

	$: timeDifference =
		data.discount?.endsAt &&
		formatDistance(currentTime, data.discount.endsAt, {
			addSuffix: false,
			includeSeconds: true,
			locale: formatDistanceLocale()
		});
	let deposit = 'partial';

	const vatRate = data.vatRate;
	const vatMult = data.displayVatIncludedInProduct ? vatMultiplier(vatRate) : 1;

	const PWYWCurrency =
		data.currencies.main === 'BTC' &&
		toCurrency('BTC', data.product.price.amount, data.product.price.currency) < 0.01
			? 'SAT'
			: data.currencies.main;
	const PWYWMinimum = computePriceForDisplay(
		toCurrency(PWYWCurrency, data.product.price.amount, data.product.price.currency) * vatMult,
		PWYWCurrency
	);
	const PWYWRecommended = data.product.recommendedPWYWAmount
		? computePriceForDisplay(
				toCurrency(PWYWCurrency, data.product.recommendedPWYWAmount, data.product.price.currency) *
					vatMult,
				PWYWCurrency
		  )
		: null;
	const PWYWMaximum = data.product.maximumPrice
		? computePriceForDisplay(
				toCurrency(
					PWYWCurrency,
					data.product.maximumPrice.amount,
					data.product.maximumPrice.currency
				) * vatMult,
				PWYWCurrency
		  )
		: null;

	let customAmount = Math.max(PWYWRecommended?.amount ?? 0, PWYWMinimum.amount);

	$: currentPicture =
		data.pictures.find((picture) => picture._id === $page.url.searchParams.get('picture')) ??
		data.pictures[0];

	$: isPreorder = isPreorderFn(data.product.availableDate, data.product.preorder);

	// The server answers every reason the product cannot be added — login, whitelist, per-person
	// cap, per-order cap, stock — in one list. The page states that list; it no longer holds a
	// second copy of any of those rules.
	$: quantityAlreadyInCart = data.cart.items
		.filter((item) => item.product._id === data.product._id)
		.reduce((total, item) => total + item.quantity, 0);
	// The stock is the one this product draws on, maybe another product's: every cart line drawing
	// on it counts against it, not only this product's lines.
	const stockOf = (product: { _id: string; stockReference?: { productId: string } }) =>
		product.stockReference?.productId || product._id;
	$: quantityOfStockInCart = data.cart.items
		.filter((item) => stockOf(item.product) === stockOf(data.product))
		.reduce((total, item) => total + item.quantity, 0);

	$: amountAvailable = Math.max(
		Math.min(
			(data.availableToVisitor ?? Infinity) - quantityOfStockInCart,
			(data.product.maxQuantityPerOrder || DEFAULT_MAX_QUANTITY_PER_ORDER) - quantityAlreadyInCart,
			// What this person may still take. Offering more than this made the picker propose a
			// quantity the cart was bound to refuse.
			(data.maxPerUserRemaining ?? Infinity) - quantityAlreadyInCart
		),
		0
	);

	$: canBuy = data.hasPosOptions
		? data.product.actionSettings.retail.canBeAddedToBasket
		: data.product.actionSettings.eShop.canBeAddedToBasket;

	function getWeekDayFromDate(date: Date) {
		return dayList[(date.getDay() + 6) % 7];
	}

	function isFullDaySchedule(endTime: string) {
		return endTime === '00:00' || endTime === '23:59';
	}

	function getScheduleEndTime(date: Date, daySpec: { start: string; end: string }) {
		const dateStr = format(date, 'yyyy-MM-dd');
		if (isFullDaySchedule(daySpec.end)) {
			return addDays(new Date(dateStr + ' 00:00'), 1);
		}
		return new Date(dateStr + ' ' + daySpec.end);
	}

	function getWorkingMinutesForDate(date: Date, daySpec: { start: string; end: string }) {
		const dateStr = format(date, 'yyyy-MM-dd');
		const scheduleStart = new Date(dateStr + ' ' + daySpec.start);
		const scheduleEnd = getScheduleEndTime(date, daySpec);
		return differenceInMinutes(scheduleEnd, scheduleStart);
	}

	function computeFreeIntervals(date: Date, events: Array<{ beginsAt: Date; endsAt?: Date }>) {
		const now = new Date();
		const weekDay = getWeekDayFromDate(date);
		const spec = data.product.bookingSpec;

		if (!spec) {
			return [];
		}

		const specForDay = spec.schedule[weekDay];

		if (!specForDay) {
			return [];
		}

		const tz = spec.schedule.timezone;
		const isToday = isSameDayInShopTz(date, now, tz);

		if (!isToday && date < now) {
			return [];
		}

		// Today is bookable only when the admin has opted in AND the cutoff hour has not passed.
		if (isToday && sameDayBlockedReason) {
			return [];
		}

		const start = new Date(format(date, 'yyyy-MM-dd') + ' ' + specForDay.start);
		const end = getScheduleEndTime(date, specForDay);

		const relevantEvents = events
			.map((e) => ({
				start: toZonedTime(e.beginsAt, Intl.DateTimeFormat().resolvedOptions().timeZone),
				end: e.endsAt
					? toZonedTime(e.endsAt, Intl.DateTimeFormat().resolvedOptions().timeZone)
					: addDays(start, 10)
			}))
			.filter((e) => e.start <= end && e.end >= start);

		const rangeList = new RangeList([start.getTime(), end.getTime()]);
		for (const event of relevantEvents) {
			rangeList.remove([event.start.getTime(), event.end.getTime()]);
		}

		const freeIntervals = rangeList.getRemainingRanges().map((range) => ({
			start: new Date(range[0]),
			end: new Date(range[1])
		}));

		if (isToday) {
			if (is24HourSlot) {
				return freeIntervals;
			}
			return freeIntervals.filter((interval) => interval.end > now);
		}

		return freeIntervals;
	}

	function computeDurations(date: Date, events: Array<{ beginsAt: Date; endsAt?: Date }>) {
		const spec = data.product.bookingSpec;

		if (!spec) {
			return [];
		}

		const intervals = computeFreeIntervals(date, events);

		if (!intervals.length) {
			return [];
		}

		if (spec.slotMinutes === FULL_DAY_MINUTES) {
			const dayOfWeek = getWeekDayFromDate(date);
			const daySpec = spec.schedule[dayOfWeek];
			if (!daySpec) {
				return [];
			}

			const workingMinutes = getWorkingMinutesForDate(date, daySpec);
			const freeMinutes = intervals.reduce(
				(sum, int) => sum + differenceInMinutes(int.end, int.start),
				0
			);

			return freeMinutes >= workingMinutes ? [{ duration: spec.slotMinutes }] : [];
		}

		const minutes = Math.max(
			...intervals.map((interval) => differenceInMinutes(interval.end, interval.start))
		);

		if (minutes <= 0) {
			return [];
		}

		return Array.from({ length: minutes / spec.slotMinutes }, (_, i) => ({
			duration: (i + 1) * spec.slotMinutes,
			qty: i + 1
		}));
	}

	function computeTimes(
		date: Date,
		durationMinutes: number,
		events: Array<{ beginsAt: Date; endsAt?: Date }>
	): Array<{ date: string; time: string }> {
		const now = new Date();
		const spec = data.product.bookingSpec;

		if (!spec) {
			return [];
		}

		const intervals = computeFreeIntervals(date, events).filter(
			(interval) => differenceInMinutes(interval.end, interval.start) >= durationMinutes
		);

		if (!intervals.length) {
			return [];
		}

		const times = intervals.flatMap((interval) => {
			const start = interval.start;
			const end = subMinutes(interval.end, durationMinutes);

			const timeSlots = [];
			let currentTime = start;

			while (currentTime <= end) {
				if (is24HourSlot || currentTime > now) {
					timeSlots.push(currentTime);
				}
				currentTime = addMinutes(currentTime, spec.slotMinutes);
			}

			return timeSlots;
		});

		return times.map((time) => ({
			date: time.toISOString(),
			time: format(time, 'HH:mm')
		}));
	}

	function addToCart(multiplier?: number) {
		$productAddedToCart = {
			product: data.product,
			quantity,
			...(data.product.type !== 'subscription' && {
				customPrice: {
					amount: customAmount,
					currency: data.product.hasVariations ? data.product.price.currency : PWYWCurrency
				}
			}),
			picture: currentPicture,
			depositPercentage:
				deposit === 'partial' && data.product.deposit ? data.product.deposit.percentage : undefined,
			...(data.product.hasVariations && {
				chosenVariations: selectedVariations
			}),
			discountPercentage:
				data.discount?.mode === 'percentage' ? data.discount?.percentage : undefined,
			...(data.product.bookingSpec && {
				priceMultiplier: multiplier ?? durationMinutes / data.product.bookingSpec.slotMinutes
			})
		};
	}
	$: freeProductsAvailable = data.freeProductsAvailable;

	let PWYWInput: HTMLInputElement | null = null;
	let acceptRestriction =
		data.product.hasSellDisclaimer && data.product.sellDisclaimer ? false : true;
	// For 24-hour slots, check if date(s) selected; for hourly slots, check if durations available
	$: wrongDay = data.product.bookingSpec
		? is24HourSlot
			? !selectedDate || computeDurations(selectedDate, events).length === 0
			: durations.length === 0
		: false;
	function checkPWYW() {
		if (!PWYWInput) {
			return true;
		}
		if (customAmount > 0 && customAmount < CURRENCY_UNIT[PWYWCurrency]) {
			PWYWInput.setCustomValidity(
				t('product.minimumForCurrency', {
					currency: PWYWCurrency,
					minimum: CURRENCY_UNIT[PWYWCurrency].toLocaleString($locale, {
						maximumFractionDigits: FRACTION_DIGITS_PER_CURRENCY[PWYWCurrency]
					})
				})
			);
			PWYWInput.reportValidity();

			return false;
		}

		PWYWInput.setCustomValidity('');

		return true;
	}
	const schema: WithContext<SchemaOrgProduct> = {
		'@context': `https://schema.org`,
		'@type': 'Product',
		name: data.product.name,
		...(data.pictures[0] && {
			image: `${$page.url.origin}/picture/raw/${data.pictures[0]._id}/format/${
				data.pictures[0].storage.formats.find((image) => image.width >= 500 && image.height >= 500)
					?.width ?? data.pictures[0].storage.formats[0].width
			}`
		}),
		description: data.product.description,
		offers: {
			'@type': 'Offer',
			price: data.product.price.amount,
			priceCurrency: data.product.price.currency
		}
	};

	let isZoomed = false;
	function handleClick() {
		isZoomed = !isZoomed;
	}

	// Seeded from the URL so the price preview and the POST body carry the forced values even
	// though no dropdown was ever rendered for them.
	let selectedVariations: Record<string, string> = { ...data.forcedVariations };
	// SvelteKit keeps this component when navigating to another product or query string, so the
	// URL's choice must be re-applied then, but not on a mere reload of the same page's data.
	let variationsSeededFor = variationSeedKey();
	function variationSeedKey() {
		return `${data.product._id}?${JSON.stringify(data.forcedVariations)}`;
	}
	$: if (data && variationSeedKey() !== variationsSeededFor) {
		variationsSeededFor = variationSeedKey();
		selectedVariations = { ...data.forcedVariations };
	}
	$: if (data.product.hasVariations) {
		customAmount = productPriceWithVariations(data.product, selectedVariations);
	}
	// Price calculation helpers
	$: basePrice = data.product.hasVariations ? customAmount : data.product.price.amount;
	$: bookingMultiplier = data.product.bookingSpec
		? durationMinutes / data.product.bookingSpec.slotMinutes
		: 1;
	$: unitPrice = basePrice * bookingMultiplier;
	$: unitPriceWithVat = unitPrice * vatMultiplier(vatRate);
	$: discountMultiplier =
		data.discount?.mode === 'percentage' && data.discount?.percentage
			? 1 - data.discount.percentage / 100
			: 1;
	$: finalPrice = unitPrice * discountMultiplier;
	$: finalPriceWithVat = unitPriceWithVat * discountMultiplier;

	let showExclTax = false;

	// Schedule calendar config
	const calendarSchedule = {
		_id: productToScheduleId(data.product._id),
		events: [] as import('$lib/types/Schedule').ScheduleEvent[],
		allowSubscription: false,
		pastEventDelay: 0
	};
	$: isDayUnavailable = (date: Date) => computeDurations(date, events).length === 0;
</script>

<svelte:head>
	<title>{data.product.name}</title>
	{#if data.product.shortDescription}
		<meta property="og:description" content={data.product.shortDescription} />
	{/if}
	<meta property="og:url" content="{$page.url.origin}{$page.url.pathname}" />
	<meta property="og:type" content="og:product" />
	<meta property="og:title" content={data.product.name} />
	{#if currentPicture}
		<meta
			property="og:image"
			content="{$page.url.origin}/picture/raw/{currentPicture._id}/format/{currentPicture.storage
				.formats[0].width}"
		/>
	{/if}
	<meta property="product:price:amount" content={String(data.product.price.amount)} />
	<meta property="product:price:currency" content={data.product.price.currency} />
	<meta property="og:type" content="og:product" />
	{#if data.product.actionSettings.googleShopping.visible}
		<!-- eslint-disable svelte/no-at-html-tags -->
		{@html serializeSchema(schema)}
	{/if}
	{#if data.product.hideFromSEO}
		<meta name="robots" content="noindex" />
	{/if}
</svelte:head>

<main
	class="{$page.data.displayFullWidthProductPages
		? 'px-10 w-full'
		: 'mx-auto max-w-7xl px-6'} py-10"
>
	{#if data.productCMSBefore}
		<CmsDesign
			challenges={data.productCMSBefore.challenges}
			tokens={data.productCMSBefore.tokens}
			sliders={data.productCMSBefore.sliders}
			products={data.productCMSBefore.products}
			pictures={data.productCMSBefore.pictures}
			tags={data.productCMSBefore.tags}
			digitalFiles={data.productCMSBefore.digitalFiles}
			hasPosOptions={data.hasPosOptions}
			specifications={data.productCMSBefore.specifications}
			contactForms={data.productCMSBefore?.contactForms}
			pageName={data.product.name}
			websiteLink={data.websiteLink}
			brandName={data.brandName}
			sessionEmail={data.email}
			countdowns={data.productCMSBefore.countdowns}
			galleries={data.productCMSBefore.galleries}
			leaderboards={data.productCMSBefore.leaderboards}
			searchlists={data.productCMSBefore.searchlists}
			schedules={data.productCMSBefore.schedules}
			class={data.product.mobile?.hideContentBefore || data.hideCmsZonesOnMobile
				? 'prose max-w-full hidden lg:block'
				: 'prose max-w-full'}
		/>
	{/if}

	<div class="flex flex-row my-12">
		<div class="w-14 min-w-[48px] py-14 mx-2 hidden lg:block">
			{#if data.pictures.length > 1}
				{#each data.pictures as picture, i}
					<a
						href={i === 0 ? $page.url.pathname : '?picture=' + picture._id}
						data-sveltekit-noscroll
					>
						<Picture
							{picture}
							class="h-12 w-12 rounded-sm my-2 object-cover {picture === currentPicture
								? 'ring-2 ring-link ring-offset-2'
								: ''} cursor-pointer"
						/>
					</a>
				{/each}
			{/if}
		</div>

		<div class="flex flex-col lg:grid lg:grid-cols-[70%_1fr] gap-2 grow pb-12">
			<div class="flex flex-col gap-4">
				<!-- add product name -->
				<h1 class="text-4xl body-title">{data.product.name}</h1>
				<!-- Getting this right with rounded borders on both chrome & FF is painful, chrome NEEDs overflow-hidden -->
				<div
					class="aspect-video w-full flex overflow-if-child-hovered-lg {isZoomed
						? 'overflow-visible relative z-50'
						: 'overflow-hidden'} overflow-hidden px-4 group"
				>
					<Picture
						picture={currentPicture}
						on:click={handleClick}
						class="mx-auto rounded h-full object-contain transition duration-500 transform {!data.disableZoomProductPicture
							? 'lg:hover:scale-150'
							: ''} basis-[content] {isZoomed ? 'lg:scale-100 scale-150' : ''}"
						sizes="(min-width: 1280px) 896px, 70vw"
					/>
				</div>
				{#if data.pictures.length > 1}
					<div class="flex flex-row min-w-[96px] sm:inline lg:hidden py-12 gap-1">
						{#each data.pictures as picture, i}
							<a
								href={i === 0 ? $page.url.pathname : '?picture=' + picture._id}
								data-sveltekit-noscroll
							>
								<Picture
									{picture}
									class="h-12 w-12 rounded-sm object-cover {picture === currentPicture
										? 'ring-2 ring-link ring-offset-2'
										: ''} cursor-pointer"
								/>
							</a>
						{/each}
					</div>
				{/if}

				{#if data.product.description.trim() || data.product.shortDescription.trim()}
					<hr class="border-gray-300" />
					<h2 class="text-[22px]">
						{data.product.displayShortDescription && data.product.shortDescription
							? data.product.shortDescription
							: 'Description'}
					</h2>
					<div class="prose body-secondaryText lg:block hidden">
						<!-- eslint-disable svelte/no-at-html-tags -->
						{@html renderMarkdown(data.product.description)}
					</div>
				{/if}
			</div>
			<div
				class="flex flex-col gap-2 border-gray-300 lg:border-l lg:border-b lg:rounded lg:pl-4 lg:pb-4 h-fit overflow-hidden"
			>
				<hr class="border-gray-300 lg:hidden mt-4 pb-2" />
				{#if data.displayVatIncludedInProduct}
					<div class="flex flex-col gap-1 lg:items-start">
						<!-- svelte-ignore a11y-click-events-have-key-events -->
						<!-- svelte-ignore a11y-no-static-element-interactions -->
						<div
							class="flex flex-col gap-1"
							class:cursor-pointer={!data.vatExempted}
							on:click={data.vatExempted ? undefined : () => (showExclTax = !showExclTax)}
						>
							<!-- A shop with VAT turned off has nothing to say about it: no rate, no caption,
							     and no toggle to a breakdown that would be empty. -->
							{#if !data.vatExempted}
								<span class="text-sm"
									>{t('product.vatIncluded')} ({t('cart.vat')}
									{vatRate}%)
									<span class="text-gray-400 text-xs ml-1">{showExclTax ? '▲' : '▼'}</span></span
								>
							{/if}
							<!-- The struck price takes its own line: on a long amount it, the badge and the
							     real price ran off the side of the card together. -->
							<div class="flex flex-wrap items-center gap-2">
								<div
									class="flex items-center gap-2"
									class:w-full={data.discount?.mode === 'percentage'}
								>
									<PriceTag
										currency={data.product.price.currency}
										class={data.discount?.mode === 'percentage'
											? 'text-xl lg:text-2xl line-through text-gray-400'
											: 'text-2xl lg:text-3xl'}
										short={!!data.discount}
										amount={unitPriceWithVat}
										main
									/>
									{#if data.discount?.mode === 'percentage' && data.discount.showBadge !== false}
										<DiscountBadge percentage={data.discount.percentage} />
									{/if}
								</div>
								{#if data.discount?.mode === 'percentage'}
									<PriceTag
										currency={data.product.price.currency}
										class="text-2xl lg:text-3xl"
										short
										amount={finalPriceWithVat}
										main
									/>
								{/if}
								{#if priceCalendarVisible}
									<button
										type="button"
										class="ml-1 shrink-0 text-gray-500 hover:text-blue-500 transition-colors"
										aria-label={t('priceCalendar.openTitle')}
										on:click|stopPropagation={openPriceCalendar}
										><svg
											width="18"
											height="18"
											viewBox="0 0 24 24"
											fill="none"
											stroke="currentColor"
											stroke-width="2"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg
										></button
									>
								{/if}
							</div>
							<PriceTag
								currency={data.product.price.currency}
								amount={data.discount?.mode === 'percentage' ? finalPriceWithVat : unitPriceWithVat}
								secondary
								class="text-base"
							/>
						</div>

						{#if showExclTax && !data.vatExempted}
							<hr class="border-gray-400 mt-2 w-full" />
							<span class="text-sm mt-1"
								>{t('product.vatExcludedEstimate')} ({t('cart.vat')} {vatRate}%)</span
							>
							<!-- The struck price takes its own line: on a long amount it, the badge and the
							     real price ran off the side of the card together. -->
							<div class="flex flex-wrap items-center gap-2">
								<div
									class="flex items-center gap-2"
									class:w-full={data.discount?.mode === 'percentage'}
								>
									<PriceTag
										currency={data.product.price.currency}
										class={data.discount?.mode === 'percentage'
											? 'text-base line-through text-gray-400'
											: 'text-lg'}
										short={!!data.discount}
										amount={unitPrice}
										main
									/>
									{#if data.discount?.mode === 'percentage' && data.discount.showBadge !== false}
										<DiscountBadge percentage={data.discount.percentage} />
									{/if}
								</div>
								{#if data.discount?.mode === 'percentage'}
									<PriceTag
										currency={data.product.price.currency}
										class="text-lg"
										short
										amount={finalPrice}
										main
									/>
								{/if}
							</div>
							<PriceTag
								currency={data.product.price.currency}
								amount={data.discount?.mode === 'percentage' ? finalPrice : unitPrice}
								secondary
								class="text-sm"
							/>
						{/if}
					</div>
				{:else}
					{@const badgePercentage =
						data.discount?.mode === 'percentage' && data.discount.showBadge !== false
							? data.discount.percentage
							: null}
					{@const showStrikeThrough = badgePercentage !== null}
					<div class="flex flex-col gap-1 lg:items-start">
						<!-- Same reason as above: the struck price gets its own line rather than sharing
						     one with the badge and the real price. -->
						<div class="flex flex-wrap items-baseline gap-3">
							<div class="flex items-baseline gap-3" class:w-full={showStrikeThrough}>
								<PriceTag
									currency={data.product.price.currency}
									class="text-2xl lg:text-4xl truncate max-w-full {showStrikeThrough
										? 'line-through text-gray-400'
										: ''}"
									short={showStrikeThrough}
									amount={unitPrice}
									main
								/>
								{#if badgePercentage !== null}
									<DiscountBadge percentage={badgePercentage} />
								{/if}
							</div>
							{#if showStrikeThrough}
								<PriceTag
									currency={data.product.price.currency}
									class="text-2xl lg:text-4xl truncate max-w-full"
									short
									amount={finalPrice}
									main
								/>
							{/if}
							{#if priceCalendarVisible}
								<button
									type="button"
									class="ml-1 self-center shrink-0 text-gray-500 hover:text-blue-500 transition-colors"
									aria-label={t('priceCalendar.openTitle')}
									on:click={openPriceCalendar}
									><svg
										width="18"
										height="18"
										viewBox="0 0 24 24"
										fill="none"
										stroke="currentColor"
										stroke-width="2"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg
									></button
								>
							{/if}
						</div>
						<PriceTag
							currency={data.product.price.currency}
							amount={showStrikeThrough ? finalPrice : unitPrice}
							secondary
							class="text-base"
						/>
						{#if !data.vatExempted}
							<span class="font-semibold text-sm">{t('product.vatExcluded')}</span>
						{/if}
					</div>
				{/if}

				{#if data.product.type === 'subscription' && data.product.subscriptionDuration}
					<SubscriptionDurationLabel duration={data.product.subscriptionDuration} />
				{/if}

				{#if data.product.type === 'subscription' && data.product.pricingSchedule?.length && data.product.subscriptionDuration}
					<span class="inline-flex items-center gap-1 text-sm text-gray-600">
						{t('product.pricingSchedule.intro')}<br />
						{#each data.product.pricingSchedule as phase, i}
							- {i === 0 ? '' : t('product.pricingSchedule.then') + ' '}{phase.value}
							{t('product.pricingScheduleUnit.' + phase.unit, { count: phase.value })} : {phase.priceAmount}
							{data.product.price.currency} / {t('product.pricingScheduleUnit.' + phase.unit, {
								count: 1
							})}<br />
						{/each}
						- {t('product.pricingSchedule.then')}
						{data.product.price.amount}
						{data.product.price.currency} / {t(
							'product.pricingScheduleUnit.' + data.product.subscriptionDuration,
							{ count: 1 }
						)}
					</span>
				{/if}

				<PriceCalendarModal
					open={showPriceCalendar}
					productId={data.product._id}
					productName={data.product.name}
					currency={data.product.price.currency}
					onClose={() => (showPriceCalendar = false)}
					showHistory={true}
					showPaid={isEmployee}
					{vatMult}
					adminOrderHref={isEmployee && data.product.alias?.[0]
						? `${data.adminPrefix}/order?productAlias=${data.product.alias[0]}`
						: ''}
				/>

				{#if freeProductsAvailable}
					<hr class="border-gray-300" />
					<h3 class="text-[22px]">
						{#if freeProductsAvailable > 1}
							{t('product.freeProductDiscountText', {
								available: freeProductsAvailable
							})}
						{:else}
							{t('product.freeProductDiscountTextSingular', {
								available: freeProductsAvailable
							})}
						{/if}
					</h3>
				{/if}

				{#if data.discount && data.discount.mode === 'percentage' && !data.product.hideDiscountExpiration && data.discount.showExpirationBanner}
					<hr class="border-gray-300" />
					<h3 class="text-[22px]">
						{#if timeDifference === null}
							{t('product.discountBannerNoTime', {
								discountPercent: data.discount.percentage
							})}
						{:else}
							{t('product.discountBanner', {
								discountPercent: data.discount.percentage,
								timespan: timeDifference
							})}
						{/if}
					</h3>

					{#if data.discount.mode === 'percentage' && data.discount.percentage === 100 && 0}
						<hr class="border-gray-300" />
						<div class="border border-[#F1DA63] bg-[#FFFBD5] p-2 rounded text-base flex gap-2">
							<IconInfo class="text-[#E4C315]" />
							<div>
								<h3 class="font-semibold">{t('product.freeWithTitle')}</h3>
								<p>
									{t('product.freeWithSub')}
								</p>
								<a href="/cabinet" class="text-[#E4C315] hover:underline"
									>{t('product.seeInCabinet')}</a
								>
							</div>
						</div>
					{/if}
				{/if}
				<hr class="border-gray-300 my-2" />

				{#if isPreorder && data.product.availableDate}
					{#if data.product.customPreorderText}
						<p>
							{data.product.customPreorderText}
						</p>
					{:else}
						<p>
							{t('product.preorderText', {
								date: new Date(data.product.availableDate).toLocaleDateString($locale, {
									year: 'numeric',
									month: 'long',
									day: 'numeric'
								})
							})}
						</p>
					{/if}
				{/if}
				{#if !data.product.availableDate || data.product.availableDate <= new Date() || isPreorder}
					{@const verb = isPreorder
						? 'preorder'
						: data.product.type === 'donation'
						? 'donate'
						: data.product.type === 'subscription'
						? 'subscribe'
						: 'buy'}
					<form
						action="?/buy"
						method="post"
						use:enhance={({ action, cancel }) => {
							if (!checkPWYW()) {
								cancel();
								return;
							}
							loading = true;
							errorMessage = '';
							errorKey = '';
							return async ({ result }) => {
								loading = false;

								if (result.type === 'error') {
									const code = result.error.code;
									const params = result.error.params ?? {};
									const key = code ? cartErrorKey(code) : undefined;
									if (key && te(key)) {
										errorKey = key;
										errorParams = params;
									} else {
										errorMessage = result.error.message;
									}
									return;
								}

								// A sale lock comes back as a typed failure. Reloading is enough to state it: the
								// page asks the evaluator on every load, so the reason appears and the button
								// greys out on its own. What matters here is not announcing a product that never
								// entered the cart.
								if (result.type === 'failure') {
									await invalidateAll();
									return;
								}

								if (!action.searchParams.has('/addToCart')) {
									return await applyAction(result);
								}

								// Capture multiplier BEFORE invalidate changes durationMinutes
								const priceMultiplier = data.product.bookingSpec
									? durationMinutes / data.product.bookingSpec.slotMinutes
									: 1;
								await invalidate(UrlDependency.Cart);
								addToCart(priceMultiplier);
								// Reset selection for 24h slot mode after adding to cart. Re-run the
								// "first available day" search so we don't drop the customer back on today
								// (or yesterday's slot) when same-day booking is forbidden or fully booked.
								// Leaves the calendar unpreselected if no slot is available within the window.
								if (is24HourSlot) {
									const next = findFirstAvailableDate(events);
									selectedDate = next;
									selectedEndDate = next;
								}
								document.body.scrollIntoView();
							};
						}}
						class="flex flex-col gap-2"
					>
						{#if canBuy}
							{#if freeProductsAvailable}
								<input type="hidden" name="freeQuantity" value={freeProductsAvailable} />
							{/if}
							{#if data.product.payWhatYouWant}
								<hr class="border-gray-300 lg:hidden mt-4 pb-2" />
								<input type="hidden" name="customPriceCurrency" value={PWYWCurrency} />
								<div class="flex flex-col gap-2 justify-between">
									<label class="w-full form-label">
										{t('product.nameYourPrice', { currency: PWYWCurrency })}
										<input
											class="form-input"
											type="number"
											min={PWYWMinimum.amount}
											max={PWYWMaximum?.amount}
											name="customPriceAmount"
											bind:value={customAmount}
											bind:this={PWYWInput}
											on:input={checkPWYW}
											placeholder={t('product.pricePlaceholder')}
											required
											step="any"
										/>
									</label>
								</div>
							{/if}
							{#if data.product.standalone && data.product.hasVariations && data.product.variationLabels}
								{#each Object.keys(data.product.variationLabels.values) as key}
									<!-- A family hidden from the page but unset by the URL only gets this far under
									     the "ignore" policy, which promises the dropdown back. -->
									{#if key in data.forcedVariations}
										<input
											type="hidden"
											name="chosenVariations[{key}]"
											value={selectedVariations[key]}
										/>
									{:else}
										<label class="mb-2" for={key}>{data.product.variationLabels.names[key]}</label>
										<select
											bind:value={selectedVariations[key]}
											id={key}
											name="chosenVariations[{key}]"
											class="form-input w-full inline cursor-pointer"
										>
											{#each Object.entries(data.product.variationLabels.values[key]) as [valueKey, valueLabel]}
												<option value={valueKey}>{valueLabel}</option>
											{/each}
										</select>
									{/if}
								{/each}
							{/if}
							{#if !oneMaxPerLine(data.product) && amountAvailable > 0}
								<label class="mb-2">
									{t('cart.quantity')}:
									<select
										name="quantity"
										bind:value={quantity}
										class="form-input w-16 ml-2 inline cursor-pointer"
									>
										{#each Array(amountAvailable)
											.fill(0)
											.map((_, i) => i + 1) as i}
											<option value={i}>{i}</option>
										{/each}
									</select>
								</label>
							{/if}
							{#if data.product.bookingSpec}
								{#if is24HourSlot}
									<!-- 24-hour slot mode: date range selection -->
									<p class="text-sm text-gray-600 mb-2">
										{t('product.booking.selectDateRange')}
									</p>
									{#if sameDayBlockedReason === 'cutoffPassed'}
										<p class="text-sm text-gray-500 mb-2">
											{t('product.booking.sameDay.cutoffPassed', {
												maxHour: data.product.bookingSpec?.sameDayBookingMaxHour ?? '14:00'
											})}
										</p>
									{:else if sameDayBlockedReason === 'disabled'}
										<p class="text-sm text-gray-500 mb-2">
											{t('product.booking.sameDay.disabled')}
										</p>
									{/if}
									<ScheduleWidgetCalendar
										schedule={calendarSchedule}
										bind:selectedDate
										bind:selectedEndDate
										rangeMode={true}
										isDayDisabled={isDayUnavailable}
										maxRangeDays={data.product.bookingSpec?.maxBookableDays ?? 0}
									/>
									{#if data.product.bookingSpec?.maxBookableDays}
										<p class="text-sm text-gray-500">
											{t('product.booking.maxRangeInfo', {
												days: data.product.bookingSpec.maxBookableDays
											})}
										</p>
									{/if}
									{t('product.booking.timezone', {
										timeZone: data.product.bookingSpec.schedule.timezone
									})}
									{#if selectedDate && availableDatesInRange.length > 0}
										<p class="font-medium mt-2">
											{#if selectedEndDate && !isSameDay(selectedDate, selectedEndDate)}
												{t('product.booking.selectedRangeWithAvailable', {
													totalDays: selectedRangeDays,
													availableDays: availableDatesInRange.length,
													dates: formatBookedDates(availableDatesInRange)
												})}
											{:else}
												{t('product.booking.selectedDate', {
													date: selectedDate.toLocaleDateString($locale)
												})}
											{/if}
										</p>
									{:else if selectedDate}
										<p class="font-medium mt-2 text-red-500">
											{t('product.booking.noAvailableDays')}
										</p>
									{/if}
									<input type="hidden" name="time" value={time} />
									<input type="hidden" name="durationMinutes" value={durationMinutes} />
									<input
										type="hidden"
										name="endDate"
										value={selectedEndDate?.toISOString() ?? ''}
									/>
									<input
										type="hidden"
										name="bookedDates"
										value={availableDatesInRange
											.map((d) =>
												data.product.bookingSpec
													? toShopTzCalendarDayInstant(
															d,
															data.product.bookingSpec.schedule.timezone
													  ).toISOString()
													: d.toISOString()
											)
											.join(',')}
									/>
								{:else}
									<!-- Hourly booking mode: single date + duration + time -->
									<ScheduleWidgetCalendar
										schedule={calendarSchedule}
										bind:selectedDate
										isDayDisabled={isDayUnavailable}
									/>
									{t('product.booking.timezone', {
										timeZone: data.product.bookingSpec.schedule.timezone
									})}
									{#if durations.length}
										<label class="form-label">
											{t('product.booking.duration')}
											<select
												class="form-input"
												bind:value={durationMinutes}
												name="durationMinutes"
											>
												{#each durations as duration}
													<option value={duration.duration}
														>{duration.duration >= 60
															? t('product.booking.hour', {
																	count: Math.floor(duration.duration / 60)
															  })
															: ''}
														{duration.duration % 60 > 0
															? t('product.booking.minute', { count: duration.duration % 60 })
															: ''}
													</option>
												{/each}
											</select>
										</label>

										<label class="form-label">
											{t('product.booking.time')}
											<select
												class="form-input"
												bind:value={time}
												name="time"
												disabled={!times.length}
											>
												{#if !times.length}
													<option value="" disabled selected
														>No available time slots for this date</option
													>
												{:else if selectedDate}
													{#each times as time}
														<option value={time.date}>
															<!-- todo: handle timezone here maybe -->
															{new Date(
																selectedDate.toJSON().slice(0, 11) + time.time
															).toLocaleTimeString($locale, {
																hour: 'numeric',
																minute: 'numeric'
															})}
														</option>
													{/each}
												{/if}
											</select>
										</label>
									{/if}
								{/if}
							{/if}
							{#if data.product.deposit}
								<label class="checkbox-label">
									<input type="radio" value="partial" name="deposit" checked bind:group={deposit} />
									{t('product.deposit.payPercentage', {
										percentage: (data.product.deposit.percentage / 100).toLocaleString('es-sv', {
											style: 'percent'
										})
									})}: <PriceTag
										main
										amount={(data.product.price.amount * data.product.deposit.percentage) / 100}
										currency={data.product.price.currency}
										inline
									/>
								</label>
								{#if !data.product.deposit.enforce}
									<label class="checkbox-label">
										<input type="radio" value="full" name="deposit" bind:group={deposit} />
										{t('product.deposit.payFullPrice')}
									</label>
								{/if}
							{/if}
							{#if errorKey}
								<p class="text-red-500"><CartErrorText key={errorKey} params={errorParams} /></p>
							{:else if errorMessage}
								<p class="text-red-500">{errorMessage}</p>
							{/if}
							{#if data.product.hasSellDisclaimer && data.product.sellDisclaimer && amountAvailable > 0 && !(data.cartMaxSeparateItems && data.cart.items.length === data.cartMaxSeparateItems)}
								<p class="text-xl font-bold">{data.product.sellDisclaimer.title}</p>
								<p>{data.product.sellDisclaimer.reason}</p>
								<label class="checkbox-labe col-span-3">
									<input
										type="checkbox"
										class="form-checkbox"
										form="checkout"
										name="acceptRestriction"
										bind:checked={acceptRestriction}
										required
									/>
									{t('ageWarning.agreement')}
								</label>
							{/if}
							{#if data.saleLocks?.length}
								{#each data.saleLocks as lock}
									<p class="text-red-500">
										<CartErrorText key={cartErrorKey(lock.code)} params={lock.params ?? {}} />
									</p>
								{/each}
								<button class="btn body-cta body-mainCTA" disabled>
									{t(`product.cta.${verb}`)}
								</button>
								{#if data.saleLocks.some((lock) => lock.code === 'LOGIN_REQUIRED')}
									<a
										href="/login"
										target="_blank"
										rel="noopener"
										class="btn body-cta body-secondaryCTA text-center"
									>
										{t('saleLock.login')}
									</a>
								{/if}
							{:else if amountAvailable === 0}
								<p class="text-red-500">
									<span class="font-bold">{t('product.outOfStock')}</span>
									<br />
									{t('product.checkBackLater')}
								</p>
							{:else if data.cartMaxSeparateItems && data.cart.items.length === data.cartMaxSeparateItems}
								<p class="text-red-500">
									{t('cart.reachedMaxPerLine')}
								</p>
							{:else if data.showCheckoutButton}
								{@const cannotOrderPhysicalProduct = data.product.shipping
									? !!data.physicalCartMinAmount &&
									  data.product.price.amount * quantity <=
											toCurrency(
												data.product.price.currency,
												data.physicalCartMinAmount,
												data.currencies.main
											)
									: false}
								<button
									class="btn body-cta body-mainCTA"
									disabled={!acceptRestriction || loading || cannotOrderPhysicalProduct || wrongDay}
									>{t(`product.cta.${verb}`)}</button
								>
								<button
									formaction="?/addToCart"
									disabled={!acceptRestriction || loading || wrongDay}
									class="btn body-cta body-secondaryCTA"
								>
									{t('product.cta.add')}
								</button>
							{:else}
								<button
									formaction="?/addToCart"
									disabled={!acceptRestriction || loading || wrongDay}
									class="btn body-cta body-mainCTA"
								>
									{t(`product.cta.${verb}`)}
								</button>
							{/if}
						{:else}
							<p>{t('product.notForSale')}</p>
						{/if}
					</form>
				{:else if data.product.customPreorderText}
					<p>
						{data.product.customPreorderText}
					</p>
				{:else}
					<p>
						{t('product.availableOn', {
							date: new Date(data.product.availableDate).toLocaleDateString($locale, {
								year: 'numeric',
								month: 'long',
								day: 'numeric'
							})
						})}
					</p>
				{/if}
				{#if data.product.cta}
					{@const showFallbackCta =
						!canBuy ||
						amountAvailable <= 0 ||
						(data.cartMaxSeparateItems && data.cart.items.length === data.cartMaxSeparateItems)}
					{#each data.product.cta as cta}
						{@const ctaHref = safeHref(cta.href)}
						{@const isExternal = cta.href.startsWith('http')}
						{#if !cta.fallback || showFallbackCta}
							<a
								href={ctaHref}
								class="btn body-cta body-secondaryCTA h-auto min-h-[2em] break-words hyphens-auto text-center {!cta.label.includes(
									' '
								)
									? 'break-all'
									: ''}"
								target={isExternal ? '_blank' : '_self'}
								download={cta.downloadLink || null}
							>
								{cta.label}
							</a>
						{/if}
					{/each}
				{/if}

				<div class="prose body-secondaryText block lg:hidden">
					<!-- eslint-disable svelte/no-at-html-tags -->
					{@html renderMarkdown(data.product.description)}
				</div>
			</div>
		</div>
	</div>
	{#if data.productCMSAfter}
		<CmsDesign
			challenges={data.productCMSAfter.challenges}
			tokens={data.productCMSAfter.tokens}
			sliders={data.productCMSAfter.sliders}
			tags={data.productCMSAfter.tags}
			products={data.productCMSAfter.products}
			pictures={data.productCMSAfter.pictures}
			digitalFiles={data.productCMSAfter.digitalFiles}
			hasPosOptions={data.hasPosOptions}
			specifications={data.productCMSAfter.specifications}
			contactForms={data.productCMSAfter.contactForms}
			pageName={data.product.name}
			websiteLink={data.websiteLink}
			brandName={data.brandName}
			sessionEmail={data.email}
			countdowns={data.productCMSAfter.countdowns}
			galleries={data.productCMSAfter.galleries}
			leaderboards={data.productCMSAfter.leaderboards}
			searchlists={data.productCMSAfter.searchlists}
			schedules={data.productCMSAfter.schedules}
			class={data.product.mobile?.hideContentAfter || data.hideCmsZonesOnMobile
				? 'prose max-w-full hidden lg:block'
				: 'prose max-w-full'}
		/>
	{/if}
</main>

<style>
	/* Note, in recent version of tailwind, probably doable with lg:has-hover:overflow-visible */
	@media (min-width: 1024px) {
		/* Global because the class is applied from an interpolated `class=` string: Svelte
		   cannot see the match statically and would prune the rule out of the bundle. */
		:global(.overflow-if-child-hovered-lg:has(:hover)) {
			overflow: visible;
			position: relative;
			z-index: 50;
		}
	}
</style>
