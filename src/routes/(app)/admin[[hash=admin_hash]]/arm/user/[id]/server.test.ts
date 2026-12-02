import { beforeEach, describe, expect, it } from 'vitest';
import { ObjectId } from 'mongodb';
import { collections } from '$lib/server/database';
import { cleanDb } from '$lib/server/test-utils';
import type { Role } from '$lib/types/Role';
import { actions } from './+page.server';

type UpdateEvent = Parameters<(typeof actions)['update']>[0];

function role(_id: string, write: string[], hasPosOptions = false): Role {
	return {
		_id,
		name: _id,
		hasPosOptions,
		permissions: { read: [], write, forbidden: [] },
		createdAt: new Date(),
		updatedAt: new Date()
	};
}

const managerRole = role('manager', ['/admin/*']);
const posManagerRole = role('pos-manager', ['/admin/*'], true);
const staffRole = role('staff', []);

async function seedStaff(hasPosOptions: boolean) {
	const _id = new ObjectId();
	await collections.users.insertOne({
		_id,
		login: 'staff',
		roleId: staffRole._id,
		hasPosOptions,
		recovery: { email: 'staff@example.com' },
		createdAt: new Date(),
		updatedAt: new Date()
	});
	return _id;
}

function callerOf(callerRole: Role) {
	return {
		_id: new ObjectId(),
		login: callerRole._id,
		roleId: callerRole._id,
		role: callerRole,
		hasPosOptions: callerRole.hasPosOptions
	};
}

async function update(callerRole: Role, staffId: ObjectId, form: Record<string, string>) {
	const body = new FormData();
	for (const [key, value] of Object.entries({
		login: 'staff',
		recoveryEmail: 'staff@example.com',
		roleId: staffRole._id,
		status: 'enabled',
		...form
	})) {
		body.set(key, value);
	}
	try {
		await actions.update({
			params: { id: staffId.toString() },
			request: new Request('http://x/admin/arm/user', { method: 'POST', body }),
			locals: { user: callerOf(callerRole) }
		} as unknown as UpdateEvent);
	} catch (thrown) {
		if ((thrown as { status?: number }).status !== 303) {
			throw thrown;
		}
	}
	return (await collections.users.findOne({ _id: staffId }))?.hasPosOptions;
}

describe('arm user update, point-of-sale access', () => {
	beforeEach(async () => {
		await cleanDb();
		await collections.roles.insertMany([managerRole, posManagerRole, staffRole]);
	});

	it.each([managerRole, posManagerRole])(
		'lets $_id grant and remove it, and edit a user who has it',
		async (manager) => {
			const staffId = await seedStaff(false);
			expect(await update(manager, staffId, { hasPosOptions: 'on', alias: 'Desk' })).toBe(true);
			expect((await collections.users.findOne({ _id: staffId }))?.alias).toBe('Desk');
			expect(await update(manager, staffId, {})).toBe(false);
		}
	);
});

describe('managing users from the ARM, whatever their role is next to the manager’s', () => {
	// A manager who opens one admin page only, next to users whose roles open far more.
	const narrowManager = role('narrow-manager', ['/admin/arm/user/*']);
	const wideRole = role('wide', ['/admin/*']);

	async function seedUser(login: string, roleId: string) {
		const _id = new ObjectId();
		await collections.users.insertOne({
			_id,
			login,
			roleId,
			recovery: { email: `${login}@example.com` },
			createdAt: new Date(),
			updatedAt: new Date()
		});
		return _id;
	}

	async function act(
		action: 'update' | 'delete',
		callerId: ObjectId,
		targetId: ObjectId,
		form: Record<string, string> = {}
	) {
		const body = new FormData();
		for (const [key, value] of Object.entries(form)) {
			body.set(key, value);
		}
		try {
			await actions[action]({
				params: { id: targetId.toString() },
				request: new Request('http://x/admin/arm/user', { method: 'POST', body }),
				locals: { user: { ...callerOf(narrowManager), _id: callerId } }
			} as never);
		} catch (thrown) {
			if ((thrown as { status?: number }).status !== 303) {
				throw thrown;
			}
		}
	}

	beforeEach(async () => {
		await cleanDb();
		await collections.roles.insertMany([narrowManager, wideRole, staffRole]);
	});

	it('edits and deletes a user whose role is wider than their own', async () => {
		const managerId = await seedUser('manager', narrowManager._id);
		const wideUserId = await seedUser('wide-user', wideRole._id);

		await act('update', managerId, wideUserId, {
			login: 'wide-renamed',
			recoveryEmail: 'wide-user@example.com',
			roleId: wideRole._id,
			status: 'enabled'
		});
		expect((await collections.users.findOne({ _id: wideUserId }))?.login).toBe('wide-renamed');

		await act('delete', managerId, wideUserId);
		expect(await collections.users.findOne({ _id: wideUserId })).toBeNull();
	});

	it('gives a user, and themselves, any role', async () => {
		const managerId = await seedUser('manager', narrowManager._id);
		const staffId = await seedUser('staff-user', staffRole._id);

		await act('update', managerId, staffId, {
			login: 'staff-user',
			recoveryEmail: 'staff-user@example.com',
			roleId: wideRole._id,
			status: 'enabled'
		});
		expect((await collections.users.findOne({ _id: staffId }))?.roleId).toBe(wideRole._id);

		await act('update', managerId, managerId, {
			login: 'manager',
			recoveryEmail: 'manager@example.com',
			roleId: staffRole._id,
			status: 'enabled'
		});
		expect((await collections.users.findOne({ _id: managerId }))?.roleId).toBe(staffRole._id);
	});
});
