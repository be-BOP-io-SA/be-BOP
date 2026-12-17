import { runtimeConfig } from '$lib/server/runtime-config';
import type { JsonObject } from 'type-fest';
import type { Actions } from './$types';
import { set } from '$lib/utils/set';
import { z } from 'zod';
import { collections } from '$lib/server/database';
import { adminPrefix } from '$lib/server/admin';
import { redirect } from '@sveltejs/kit';
import { generatePicture } from '$lib/server/picture';
import type { CMSPage } from '$lib/types/CmsPage';
import { generateId } from '$lib/utils/generateId';

export async function load() {
	// A category saved without a slug gets one now, so that its "Add picture" link points to it.
	const cti = runtimeConfig.customerTouchInterface;
	const savedCategories = cti?.categories;
	if (cti && savedCategories?.some((category) => !category.slug)) {
		const repaired = {
			...cti,
			categories: savedCategories.map((category) => ({
				...category,
				slug: category.slug || generateId(category.label, true).toLowerCase()
			}))
		};
		await collections.runtimeConfig.updateOne(
			{ _id: 'customerTouchInterface' },
			{ $set: { data: repaired, updatedAt: new Date() } },
			{ upsert: true }
		);
		runtimeConfig.customerTouchInterface = repaired;
	}
	const pictures = await collections.pictures
		.find({ ctiCategorySlug: { $exists: true } }) // Checks if the field exists
		.sort({ createdAt: 1 })
		.toArray();
	const cmsPages = await collections.cmsPages
		.find({})
		.project<Pick<CMSPage, '_id'>>({
			_id: 1
		})
		.toArray();
	return {
		enableCustomerTouchInterface: runtimeConfig.enableCustomerTouchInterface,
		cti: runtimeConfig.customerTouchInterface,
		pictures,
		cmsPages
	};
}

export const actions: Actions = {
	update: async ({ request }) => {
		const formData = await request.formData();
		const json: JsonObject = {};
		for (const [key, value] of formData) {
			set(json, key, value);
		}

		const categorySchema = z.object({
			slug: z.string(),
			cmsSlug: z.string(),
			label: z.string(),
			isArchived: z.boolean({ coerce: true }),
			position: z.coerce.number().default(0),
			pictureId: z.string().trim().min(1).max(500).optional()
		});
		const parsed = z
			.object({
				categories: z.array(categorySchema).optional(),
				enableCustomerLogin: z.boolean({ coerce: true }),
				hideBrandName: z.boolean({ coerce: true }),
				timeoutNostrSeconds: z.number({ coerce: true }).int().min(10),
				timeoutDroppedSeconds: z.number({ coerce: true }).int().min(1),
				welcomeCmsSlug: z.string().optional()
			})
			.parse(json);
		const parsedCti = z
			.object({
				enableCustomerTouchInterface: z.boolean({ coerce: true })
			})
			.parse(json);
		const oldCategorySlug = new Set(
			runtimeConfig.customerTouchInterface?.categories?.map((category) => category.slug) || []
		);
		// A category whose slug did not reach the form still gets one, or its pictures would be
		// attached to no category.
		const categories = parsed.categories?.map(({ pictureId, ...category }) => ({
			category: {
				...category,
				slug: category.slug || generateId(category.label, true).toLowerCase()
			},
			pictureId
		}));
		parsed.categories = categories?.map(({ category }) => category);

		await Promise.all(
			(categories ?? [])
				.filter(({ category, pictureId }) => pictureId && !oldCategorySlug.has(category.slug))
				.map(({ category, pictureId }) =>
					generatePicture(pictureId as string, { ctiCategorySlug: category.slug })
				)
		);

		await collections.runtimeConfig.updateOne(
			{
				_id: 'enableCustomerTouchInterface'
			},
			{
				$set: {
					data: parsedCti.enableCustomerTouchInterface,
					updatedAt: new Date()
				}
			},
			{
				upsert: true
			}
		);
		runtimeConfig.enableCustomerTouchInterface = parsedCti.enableCustomerTouchInterface;

		if (parsedCti.enableCustomerTouchInterface) {
			await collections.runtimeConfig.updateOne(
				{
					_id: 'customerTouchInterface'
				},
				{
					$set: {
						data: parsed,
						updatedAt: new Date()
					}
				},
				{
					upsert: true
				}
			);
			runtimeConfig.customerTouchInterface = parsed;
		}

		throw redirect(303, `${adminPrefix()}/cti`);
	}
};
