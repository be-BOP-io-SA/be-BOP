<script lang="ts">
	import { enhance } from '$app/forms';
	import { useI18n } from '$lib/i18n';
	import { MultiSelect } from 'svelte-multiselect';

	export let data;

	const { t } = useI18n();

	const percentageDiscounts = data.discounts.filter((discount) => discount.mode === 'percentage');
	const option = (id: string) => ({
		value: id,
		label: percentageDiscounts.find((discount) => discount._id === id)?.name ?? id
	});
	let nextRowId = 0;
	let combinationRows = data.cumulativeDiscountCombinations.map((combination) => ({
		id: nextRowId++,
		selected: combination.map(option)
	}));
</script>

<a href="{data.adminPrefix}/discount/new" class="underline block"
	>{t('admin.discount.addDiscount')}</a
>

<h1 class="text-3xl">{t('admin.discount.listOfDiscount')}</h1>
<ul>
	{#each data.discounts as discount}
		<li>
			<a href="{data.adminPrefix}/discount/{discount._id}" class="underline text-blue">
				{discount.name}
			</a>
			-
			<span class="text-gray-550">[{t('admin.discount.discountLabel', { id: discount._id })}]</span>
		</li>
	{:else}
		{t('admin.discount.noDiscountsYet')}
	{/each}
</ul>

<h2 class="text-2xl mt-8">{t('admin.discount.cumulativeTitle')}</h2>
<p class="text-sm">{t('admin.discount.cumulativeHint')}</p>
<form
	method="post"
	action="?/saveCumulativeCombinations"
	class="flex flex-col gap-4 mt-2"
	use:enhance={() =>
		async ({ update }) =>
			update({ reset: false })}
>
	{#each combinationRows as row, i (row.id)}
		<div class="flex gap-2 items-center">
			<MultiSelect
				--sms-options-bg="var(--body-mainPlan-backgroundColor)"
				name="combinations[{i}]"
				options={percentageDiscounts.map((discount) => option(discount._id))}
				bind:selected={row.selected}
			/>
			<button
				type="button"
				on:click={() => (combinationRows = combinationRows.filter((r) => r.id !== row.id))}
				>🗑️</button
			>
		</div>
	{/each}
	<div class="flex gap-4">
		<button
			type="button"
			class="btn body-secondaryCTA"
			on:click={() => (combinationRows = [...combinationRows, { id: nextRowId++, selected: [] }])}
		>
			{t('admin.discount.addCumulativeCombination')}
		</button>
		<button type="submit" class="btn body-mainCTA">{t('admin.discount.saveCumulative')}</button>
	</div>
</form>
