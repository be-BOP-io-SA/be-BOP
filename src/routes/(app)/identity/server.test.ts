import { beforeEach, describe, expect, it } from 'vitest';
import { isRedirect } from '@sveltejs/kit';
import { ObjectId } from 'mongodb';
import { cleanDb } from '$lib/server/test-utils';
import { SUPER_ADMIN_ROLE_ID } from '$lib/types/User';
import { actions, load } from './+page.server';

const ADDRESS = 'paul@example.com';

type Locals = Record<string, unknown>;

/** What a call returned, or what it threw: a redirect is thrown. */
async function outcome(call: () => Promise<unknown>) {
	try {
		return await call();
	} catch (thrown) {
		return thrown;
	}
}

function open(locals: Locals) {
	const event = { locals: { language: 'en', ...locals } };
	return outcome(() => load(event as unknown as Parameters<typeof load>[0]));
}

function save(locals: Locals) {
	const request = new Request('http://shop.example/identity', {
		method: 'POST',
		body: new FormData()
	});
	const event = { request, locals: { language: 'en', ...locals } };
	return outcome(() => actions.default(event as unknown as Parameters<typeof actions.default>[0]));
}

function redirectedTo(result: unknown) {
	return isRedirect(result) ? result.location : undefined;
}

const googleSession = (emailVerified: boolean) => ({
	sso: [{ provider: 'google', id: 'paul', name: 'Paul', email: ADDRESS, emailVerified }]
});

describe('/identity', () => {
	beforeEach(async () => {
		await cleanDb();
	});

	it.each<[string, Locals]>([
		['a blank session', {}],
		[
			'an employee signed in without a contact address',
			{ user: { _id: new ObjectId(), roleId: SUPER_ADMIN_ROLE_ID } }
		],
		['an e-mail the sign-in provider does not attest', googleSession(false)]
	])('sends %s to the login page, to read it and to save it', async (_, locals) => {
		expect(redirectedTo(await open(locals))).toBe('/login');
		expect(redirectedTo(await save(locals))).toBe('/login');
	});

	it.each<[string, Locals]>([
		['an e-mail sign-in link', { email: ADDRESS }],
		['a provider that attests the e-mail', googleSession(true)]
	])('opens to a session signed in with %s', async (_, locals) => {
		expect(await open(locals)).toMatchObject({
			signedInAddress: { kind: 'email', address: ADDRESS }
		});
	});
});
