import { beforeEach, describe, expect, it } from 'vitest';
import { ObjectId } from 'mongodb';
import { collections } from '$lib/server/database';
import { cleanDb } from '$lib/server/test-utils';
import type { Role } from '$lib/types/Role';
import { actions as newActions } from './new/+page.server';
import { actions as roleActions } from './[id]/+page.server';

// Whoever the ARM lets manage roles does, whether or not they are the super admin.
const armManager = { _id: new ObjectId(), login: 'arm-manager', roleId: 'arm-manager' };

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
			request: new Request('http://x/admin/arm/role', { method: 'POST', body }),
			locals: { user: armManager }
		} as never);
	} catch (thrown) {
		if ((thrown as { status?: number }).status !== 303) {
			throw thrown;
		}
	}
}

describe('an ARM manager who is not the super admin', () => {
	beforeEach(async () => {
		await cleanDb();
		await collections.roles.insertMany([role('arm-manager', ['/admin/arm/*']), role('staff', [])]);
	});

	it('creates a role', async () => {
		await submit(
			newActions.default,
			{},
			{ id: 'cashier', name: 'Cashier', write: JSON.stringify(['/admin/product/*']) }
		);

		expect((await collections.roles.findOne({ _id: 'cashier' }))?.permissions.write).toEqual([
			'/admin/product/*'
		]);
	});

	it('changes the permissions of a role', async () => {
		await submit(
			roleActions.update,
			{ id: 'staff' },
			{ name: 'Staff', write: JSON.stringify(['/admin/order/*']) }
		);

		expect((await collections.roles.findOne({ _id: 'staff' }))?.permissions.write).toEqual([
			'/admin/order/*'
		]);
	});

	it('deletes a role no user has', async () => {
		await submit(roleActions.delete, { id: 'staff' }, {});

		expect(await collections.roles.findOne({ _id: 'staff' })).toBeNull();
	});
});
