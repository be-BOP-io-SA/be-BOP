<script lang="ts">
	import { useI18n } from '$lib/i18n';
	import PriceTag from '$lib/components/PriceTag.svelte';
	import IconFilter from '~icons/ant-design/filter-outlined';
	import IconFiltering from '~icons/ant-design/filter-filled';

	export let data;

	const { t, locale } = useI18n();
	const tf = (key: string) => t(`pos.terminal.paidFilters.${key}`);

	type Paid = (typeof data.paid)[number];
	type Filters = {
		operator: string;
		method: string;
		amountMin: number | null;
		amountMax: number | null;
		from: string;
		to: string;
	};

	// The filters narrow down the payments of the open session, which are all on the page already.
	let operator = '';
	let method = '';
	let amountMin: number | null = null;
	let amountMax: number | null = null;
	let from = '';
	let to = '';
	let filtersOpen = false;

	const unique = (values: string[]) => [...new Set(values)];
	$: operators = unique(data.paid.flatMap((paid) => (paid.operator ? [paid.operator] : [])));
	$: methods = unique(data.paid.map((paid) => paid.method));
	$: currency = data.paid[0]?.total.currency;

	const methodLabel = (value: string) =>
		value === 'card' ? t('pos.terminal.methodCardStripe') : t(`checkout.paymentMethod.${value}`);

	const detailOf = (paid: Paid) =>
		paid.operator ? `${methodLabel(paid.method)} · ${paid.operator}` : methodLabel(paid.method);

	/** A date and time typed in the form, as the phone's local time. */
	const timeOf = (value: string) => new Date(value).getTime();

	function matches(paid: Paid, filters: Filters) {
		const total = paid.total.amount;
		const at = new Date(paid.createdAt).getTime();
		return (
			(!filters.operator || paid.operator === filters.operator) &&
			(!filters.method || paid.method === filters.method) &&
			(typeof filters.amountMin !== 'number' || total >= filters.amountMin) &&
			(typeof filters.amountMax !== 'number' || total <= filters.amountMax) &&
			(!filters.from || at >= timeOf(filters.from)) &&
			(!filters.to || at <= timeOf(filters.to))
		);
	}

	$: filters = { operator, method, amountMin, amountMax, from, to };
	$: shown = data.paid.filter((paid) => matches(paid, filters));
	// The icon is filled while a filter narrows the list down.
	$: filtering = Object.values(filters).some(
		(value) => typeof value === 'number' || (typeof value === 'string' && value !== '')
	);

	function reset() {
		operator = '';
		method = '';
		amountMin = null;
		amountMax = null;
		from = '';
		to = '';
	}
</script>

<main class="flex-1 flex flex-col items-center justify-center gap-4 p-4 body-mainPlan">
	<div class="w-full max-w-sm flex items-center justify-between gap-2">
		<h1 class="text-2xl">{t('pos.terminal.paidPayments')}</h1>
		{#if data.paid.length}
			<button
				type="button"
				aria-label={tf('title')}
				aria-expanded={filtersOpen}
				on:click={() => (filtersOpen = !filtersOpen)}
			>
				<svelte:component this={filtering ? IconFiltering : IconFilter} class="w-7 h-7" />
			</button>
		{/if}
	</div>
	{#if data.paid.length && filtersOpen}
		<div class="w-full max-w-sm flex flex-col gap-3">
			<label class="form-label">
				{tf('operator')}
				<select class="form-input" bind:value={operator}>
					<option value="">{tf('all')}</option>
					{#each operators as alias}
						<option value={alias}>{alias}</option>
					{/each}
				</select>
			</label>
			<label class="form-label">
				{tf('method')}
				<select class="form-input" bind:value={method}>
					<option value="">{tf('all')}</option>
					{#each methods as value}
						<option {value}>{methodLabel(value)}</option>
					{/each}
				</select>
			</label>
			<div class="flex gap-2">
				<label class="form-label w-1/2">
					{tf('amountMin')} ({currency})
					<input
						type="number"
						min="0"
						step="any"
						inputmode="decimal"
						class="form-input"
						bind:value={amountMin}
					/>
				</label>
				<label class="form-label w-1/2">
					{tf('amountMax')} ({currency})
					<input
						type="number"
						min="0"
						step="any"
						inputmode="decimal"
						class="form-input"
						bind:value={amountMax}
					/>
				</label>
			</div>
			<label class="form-label">
				{tf('from')}
				<input type="datetime-local" class="form-input" bind:value={from} />
			</label>
			<label class="form-label">
				{tf('to')}
				<input type="datetime-local" class="form-input" bind:value={to} />
			</label>
			<button type="button" class="btn pos-secondary" on:click={reset}>{tf('reset')}</button>
		</div>
	{/if}
	{#each shown as paid (paid.id)}
		<a
			href="/pos/terminal/payment/{paid.id}"
			class="btn pos-secondary w-full max-w-sm flex justify-between items-center text-lg py-3"
		>
			<span class="flex flex-col items-start">
				<span>#{paid.number}{paid.externalRef ? ` · ${paid.externalRef}` : ''}</span>
				<span class="text-sm opacity-70">{detailOf(paid)}</span>
				<span class="text-sm opacity-70">{new Date(paid.createdAt).toLocaleString($locale)}</span>
			</span>
			<span class="flex flex-col items-end">
				<PriceTag inline amount={paid.total.amount} currency={paid.total.currency} />
				{#if paid.price.currency !== paid.total.currency}
					<PriceTag
						inline
						class="text-sm opacity-70"
						amount={paid.price.amount}
						currency={paid.price.currency}
					/>
				{/if}
			</span>
		</a>
	{:else}
		<p>{data.paid.length ? tf('noMatch') : t('pos.terminal.noPaidPayments')}</p>
	{/each}
</main>
