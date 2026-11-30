import { beforeEach, describe, expect, it } from 'vitest';
import { ObjectId } from 'mongodb';
import { cleanDb } from './test-utils';
import { collections } from './database';
import {
	badgeOwner,
	newBadgeIdentifier,
	openOperatorSession,
	operatorFromBadge,
	operatorFromPin,
	operatorOfSession,
	removePosBadge,
	setPosBadge,
	setPosBadgeSuspended,
	setPosPin
} from './arm-pos';

describe('arm-pos', () => {
	const userId = new ObjectId();

	beforeEach(async () => {
		await cleanDb();
		await collections.roles.insertOne({
			_id: 'cashier',
			name: 'Cashier',
			posActions: ['charge'],
			permissions: { read: [], write: [], forbidden: [] },
			createdAt: new Date(),
			updatedAt: new Date()
		});
		await collections.users.insertOne({
			_id: userId,
			login: 'alice',
			alias: 'Alice',
			roleId: 'cashier',
			createdAt: new Date(),
			updatedAt: new Date()
		});
	});

	it('signs an operator in with the right PIN only', async () => {
		await setPosPin(userId, '1234');

		expect((await operatorFromPin(userId, '1234'))?.actions).toEqual(['charge']);
		expect(await operatorFromPin(userId, '4321')).toBeNull();
	});

	it('opens only the profile of its operator with a badge', async () => {
		const badge = newBadgeIdentifier();
		await setPosBadge(userId, badge);

		expect((await operatorFromBadge(userId, badge))?.alias).toBe('Alice');
		expect(await operatorFromBadge(new ObjectId(), badge)).toBeNull();
		expect((await badgeOwner(badge))?.alias).toBe('Alice');
	});

	it('stops a replaced, suspended or removed badge from signing in', async () => {
		const first = newBadgeIdentifier();
		await setPosBadge(userId, first);
		const second = newBadgeIdentifier();
		await setPosBadge(userId, second);
		expect(await operatorFromBadge(userId, first)).toBeNull();
		expect(await badgeOwner(first)).toBeNull();
		expect(await operatorFromBadge(userId, second)).not.toBeNull();

		await setPosBadgeSuspended(userId, true);
		expect(await operatorFromBadge(userId, second)).toBeNull();
		expect((await badgeOwner(second))?.suspended).toBe(true);

		await setPosBadgeSuspended(userId, false);
		await removePosBadge(userId);
		expect(await operatorFromBadge(userId, second)).toBeNull();
		expect(await badgeOwner(second)).toBeNull();
	});

	it('keeps an operator session to the terminal it was opened on', async () => {
		const terminal = new ObjectId();
		const token = await openOperatorSession(terminal, userId);

		expect((await operatorOfSession(token, terminal))?.alias).toBe('Alice');
		expect(await operatorOfSession(token, new ObjectId())).toBeNull();
	});
});
