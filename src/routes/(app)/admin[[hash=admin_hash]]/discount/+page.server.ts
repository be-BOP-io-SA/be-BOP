import { collections } from '$lib/server/database';
import { runtimeConfig } from '$lib/server/runtime-config';
import { persistConfigElement } from '$lib/server/utils/persistConfig';

export const load = async () => {
	const discounts = await collections.discounts.find({}).toArray();

	return {
		discounts,
		cumulativeDiscountCombinations: runtimeConfig.cumulativeDiscountCombinations
	};
};

export const actions = {
	saveCumulativeCombinations: async ({ request }) => {
		const formData = await request.formData();
		const percentageDiscounts = await collections.discounts
			.find({ mode: 'percentage' })
			.project<{ _id: string }>({ _id: 1 })
			.toArray();
		const percentageIds = new Set(percentageDiscounts.map((d) => d._id));
		const idsOf = (value: FormDataEntryValue) =>
			(JSON.parse(String(value || '[]')) as Array<{ value: string }>)
				.map((option) => option.value)
				.filter((id) => percentageIds.has(id));
		// A combination holds the discounts that apply together: fewer than two is no combination.
		const combinations = [...formData.entries()]
			.filter(([key]) => /^combinations\[\d+]$/.test(key))
			.map(([, value]) => [...new Set(idsOf(value))])
			.filter((combination) => combination.length > 1);

		await persistConfigElement('cumulativeDiscountCombinations', combinations);
		runtimeConfig.cumulativeDiscountCombinations = combinations;
	}
};
