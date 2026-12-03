import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ObjectId } from 'mongodb';
import { collections } from '$lib/server/database';
import { cleanDb } from '$lib/server/test-utils';
import type { Role } from '$lib/types/Role';
import { actions } from './+page.server';

vi.mock('$lib/server/sendNotification.js', () => ({
	sendResetPasswordNotification: async () => undefined
}));

function role(_id: string, write: string[]): Role {
	return {
		_id,
		name: _id,
		hasPosOptions: false,
		permissions: { read: [], write, forbidden: [] },
		createdAt: new Date(),
		updatedAt: new Date()
	};
}

// A role that opens nothing but the users page: the roles it hands out are the ARM's to choose.
const narrowManager = role('narrow-manager', ['/admin/arm/user/*']);
const wideRole = role('wide', ['/admin/*']);

async function create(roleId: string) {
	const body = new FormData();
	body.set('login', 'new-user');
	body.set('email', 'new-user@example.com');
	body.set('roleId', roleId);
	try {
		await actions.default({
			request: new Request('http://x/admin/arm/user/new', { method: 'POST', body }),
			locals: {
				user: { _id: new ObjectId(), login: 'm', roleId: narrowManager._id, role: narrowManager }
			}
		} as never);
	} catch (thrown) {
		if ((thrown as { status?: number }).status !== 303) {
			throw thrown;
		}
	}
	return collections.users.findOne({ login: 'new-user' });
}

describe('creating a user from the ARM', () => {
	beforeEach(async () => {
		await cleanDb();
		await collections.roles.insertMany([narrowManager, wideRole]);
	});

	it('gives the new user any role but the super admin one, even a wider role than the manager’s', async () => {
		expect((await create('wide'))?.roleId).toBe('wide');
	});
});
