import { beforeEach, describe, expect, it } from 'vitest';
import { ObjectId } from 'mongodb';
import { collections } from '$lib/server/database';
import { cleanDb } from '$lib/server/test-utils';
import { actions as pageActions } from './[slug]/+page.server';
import { actions as translationActions } from './[slug]/translations/+page.server';
import { actions as newPageActions } from './new/+page.server';

// A role with access to the CMS, not the super admin: the ARM alone decides who may edit it.
const editor = { _id: new ObjectId(), login: 'cms-editor', roleId: 'cms-editor' };

async function submit(
	action: (event: never) => Promise<unknown>,
	params: Record<string, string>,
	fields: Record<string, string>
) {
	const body = new FormData();
	for (const [key, value] of Object.entries(fields)) {
		body.set(key, value);
	}
	try {
		await action({
			params,
			request: new Request('http://x/admin/cms', { method: 'POST', body }),
			locals: { user: editor }
		} as never);
	} catch (thrown) {
		if ((thrown as { status?: number }).status !== 303) {
			throw thrown;
		}
	}
}

const page = (slug: string) => collections.cmsPages.findOne({ _id: slug });

async function seedRawPage(slug: string) {
	await collections.cmsPages.insertOne({
		_id: slug,
		title: 'Raw page',
		content: '<script>old()</script>',
		shortDescription: '',
		displayRawContent: true,
		createdAt: new Date(),
		updatedAt: new Date()
	} as never);
}

describe('a CMS editor who is not the super admin', () => {
	beforeEach(cleanDb);

	it('saves a page that displays raw content, and keeps or clears the option as asked', async () => {
		await seedRawPage('raw');
		const edit = { title: 'Raw page', content: '<script>new()</script>', shortDescription: '' };

		await submit(pageActions.update, { slug: 'raw' }, { ...edit, displayRawContent: 'on' });
		expect(await page('raw')).toMatchObject({
			content: '<script>new()</script>',
			displayRawContent: true
		});

		await submit(pageActions.update, { slug: 'raw' }, edit);
		expect((await page('raw'))?.displayRawContent).toBe(false);
	});

	it('turns the option on for an ordinary page', async () => {
		await collections.cmsPages.insertOne({
			_id: 'plain',
			title: 'Plain',
			content: '',
			shortDescription: '',
			createdAt: new Date(),
			updatedAt: new Date()
		} as never);

		await submit(
			pageActions.update,
			{ slug: 'plain' },
			{ title: 'Plain', content: '', shortDescription: '', displayRawContent: 'on' }
		);

		expect((await page('plain'))?.displayRawContent).toBe(true);
	});

	it('saves the translations of a page that displays raw content', async () => {
		await seedRawPage('raw');

		await submit(
			translationActions.default,
			{ slug: 'raw' },
			{
				language: 'fr',
				title: 'Page brute',
				content: '<script>fr()</script>',
				shortDescription: 'x'
			}
		);

		expect((await page('raw'))?.translations?.fr).toMatchObject({ title: 'Page brute' });
	});

	it('creates a page that displays raw content', async () => {
		await submit(
			newPageActions.default,
			{},
			{
				slug: 'new-raw',
				title: 'New raw',
				content: '<script>x()</script>',
				shortDescription: '',
				displayRawContent: 'on'
			}
		);

		expect((await page('new-raw'))?.displayRawContent).toBe(true);
	});
});
