import { createHash, randomBytes } from 'node:crypto';
import bcryptjs from 'bcryptjs';
import { ObjectId } from 'mongodb';
import { collections } from './database';
import { POS_ACTIONS, type PosAction } from '$lib/types/PosAction';
import { CUSTOMER_ROLE_ID, SUPER_ADMIN_ROLE_ID } from '$lib/types/User';
import type { User } from '$lib/types/User';

/**
 * arm-pos: who may do what on a paired terminal. Operators are be-BOP users; their role says which
 * terminal actions they may take. On the terminal they pick their name, then type their PIN or
 * present their NFC badge.
 */

/** A PIN is typed on the terminal's keypad: digits only. */
const PIN_PATTERN = /^\d{4,12}$/;
/** What a badge holds: a random string be-BOP draws, of letters, either case, and digits. */
const BADGE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const NEW_BADGE_LENGTH = 64;
const BADGE_PATTERN = /^[A-Za-z0-9]{64}$/;
const PREFIX_LENGTH = 6;
/** An operator stays signed in on a terminal this long without using it. */
const SESSION_IDLE_MS = 12 * 60 * 60 * 1000;

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export type PosOperator = {
	_id: ObjectId;
	alias: string;
	actions: PosAction[];
	/** Only the super-admin reads, writes and empties badges on a terminal. */
	superAdmin: boolean;
	hasPin: boolean;
	hasBadge: boolean;
};

async function operatorOf(user: User & { _id: ObjectId }): Promise<PosOperator | null> {
	if (user.disabled || user.roleId === CUSTOMER_ROLE_ID) {
		return null;
	}
	const actions =
		user.roleId === SUPER_ADMIN_ROLE_ID
			? [...POS_ACTIONS]
			: (await collections.roles.findOne({ _id: user.roleId }))?.posActions ?? [];
	if (!actions.length) {
		return null;
	}
	return {
		_id: user._id,
		alias: user.alias || user.login,
		actions,
		superAdmin: user.roleId === SUPER_ADMIN_ROLE_ID,
		hasPin: !!user.posPin,
		hasBadge: !!user.posBadge && !user.posBadge.suspendedAt
	};
}

/**
 * The users who may sign in on a terminal: a PoS action through their role, and a PIN or a badge.
 * Suspending the badge in ARM PoS disables the account on terminals: it is no longer offered.
 */
export async function terminalOperators(): Promise<PosOperator[]> {
	const users = await collections.users
		.find({
			roleId: { $ne: CUSTOMER_ROLE_ID },
			disabled: { $ne: true },
			'posBadge.suspendedAt': { $exists: false },
			$or: [{ posPin: { $exists: true } }, { posBadge: { $exists: true } }]
		})
		.toArray();
	const operators = await Promise.all(users.map(operatorOf));
	return operators.filter((operator): operator is PosOperator => !!operator);
}

export type BadgeCandidate = PosOperator & { badgeWrittenAt: Date | null };

/** The users a badge can be written for: a PoS action through their role, PIN or not. */
export async function badgeCandidates(): Promise<BadgeCandidate[]> {
	const users = await collections.users
		.find({ roleId: { $ne: CUSTOMER_ROLE_ID }, disabled: { $ne: true } })
		.sort({ alias: 1, login: 1 })
		.toArray();
	const candidates = await Promise.all(
		users.map(async (user) => {
			const operator = await operatorOf(user);
			return operator && { ...operator, badgeWrittenAt: user.posBadge?.createdAt ?? null };
		})
	);
	return candidates.filter((candidate): candidate is BadgeCandidate => !!candidate);
}

export function isValidPin(pin: string): boolean {
	return PIN_PATTERN.test(pin);
}

export async function setPosPin(userId: ObjectId, pin: string | null): Promise<void> {
	if (pin === null) {
		await collections.users.updateOne({ _id: userId }, { $unset: { posPin: 1 } });
		return;
	}
	if (!isValidPin(pin)) {
		throw new Error('A PIN is 4 to 12 digits');
	}
	await collections.users.updateOne(
		{ _id: userId },
		{ $set: { posPin: await bcryptjs.hash(pin, 10), updatedAt: new Date() } }
	);
}

/** A new badge content, drawn evenly from the badge alphabet; stored once written on a card. */
export function newBadgeIdentifier(): string {
	let identifier = '';
	while (identifier.length < NEW_BADGE_LENGTH) {
		for (const byte of randomBytes(NEW_BADGE_LENGTH)) {
			// 248 is the largest multiple of 62 under 256: above it, a byte would favour some letters.
			if (byte < 248 && identifier.length < NEW_BADGE_LENGTH) {
				identifier += BADGE_ALPHABET[byte % BADGE_ALPHABET.length];
			}
		}
	}
	return identifier;
}

export function isValidBadge(identifier: string): boolean {
	return BADGE_PATTERN.test(identifier);
}

/** Gives the operator the badge just written on a card: their previous card stops working. */
export async function setPosBadge(userId: ObjectId, identifier: string): Promise<void> {
	if (!isValidBadge(identifier)) {
		throw new Error('A badge is 64 letters and digits');
	}
	await collections.users.updateOne(
		{ _id: userId },
		{
			$set: {
				posBadge: {
					hash: sha256(identifier),
					prefix: identifier.slice(0, PREFIX_LENGTH),
					createdAt: new Date()
				},
				updatedAt: new Date()
			}
		}
	);
}

export async function setPosBadgeSuspended(userId: ObjectId, suspended: boolean): Promise<void> {
	await collections.users.updateOne(
		{ _id: userId, posBadge: { $exists: true } },
		suspended
			? { $set: { 'posBadge.suspendedAt': new Date() } }
			: { $unset: { 'posBadge.suspendedAt': 1 } }
	);
}

export async function removePosBadge(userId: ObjectId): Promise<void> {
	await collections.users.updateOne({ _id: userId }, { $unset: { posBadge: 1 } });
}

/** Whose badge a card holds, for the super-admin to check it. */
export async function badgeOwner(
	identifier: string
): Promise<{ userId: ObjectId; alias: string; writtenAt: Date; suspended: boolean } | null> {
	if (!isValidBadge(identifier)) {
		return null;
	}
	const user = await collections.users.findOne({ 'posBadge.hash': sha256(identifier) });
	if (!user?.posBadge) {
		return null;
	}
	return {
		userId: user._id,
		alias: user.alias || user.login,
		writtenAt: user.posBadge.createdAt,
		suspended: !!user.posBadge.suspendedAt
	};
}

export async function operatorFromPin(userId: ObjectId, pin: string): Promise<PosOperator | null> {
	const user = await collections.users.findOne({ _id: userId });
	// A suspended badge disables the account on terminals, its PIN included.
	if (
		!user?.posPin ||
		user.posBadge?.suspendedAt ||
		!isValidPin(pin) ||
		!(await bcryptjs.compare(pin, user.posPin))
	) {
		return null;
	}
	return operatorOf(user);
}

/** The badge stands for the password of the operator chosen first: it opens no other profile. */
export async function operatorFromBadge(
	userId: ObjectId,
	identifier: string
): Promise<PosOperator | null> {
	if (!isValidBadge(identifier)) {
		return null;
	}
	const user = await collections.users.findOne({ _id: userId });
	if (!user?.posBadge || user.posBadge.suspendedAt || user.posBadge.hash !== sha256(identifier)) {
		return null;
	}
	return operatorOf(user);
}

/**
 * The badge belongs to someone who can no longer sign in with it: the badge is suspended, or the
 * account is disabled or no longer works on terminals.
 */
export async function isDisabledBadge(identifier: string): Promise<boolean> {
	if (!isValidBadge(identifier)) {
		return false;
	}
	const user = await collections.users.findOne({ 'posBadge.hash': sha256(identifier) });
	if (!user?.posBadge) {
		return false;
	}
	return !!user.posBadge.suspendedAt || !(await operatorOf(user));
}

/** Signs an operator in on one terminal; the token goes in a cookie of that terminal. */
export async function openOperatorSession(
	apiKeyId: ObjectId,
	operatorId: ObjectId
): Promise<string> {
	const token = randomBytes(24).toString('base64url');
	const now = new Date();
	await collections.posOperatorSessions.insertOne({
		_id: new ObjectId(),
		tokenHash: sha256(token),
		apiKeyId,
		userId: operatorId,
		createdAt: now,
		lastSeenAt: now
	});
	return token;
}

/** The operator signed in on this terminal, if still allowed. */
export async function operatorOfSession(
	token: string | undefined,
	apiKeyId: ObjectId
): Promise<PosOperator | null> {
	if (!token) {
		return null;
	}
	const session = await collections.posOperatorSessions.findOne({
		tokenHash: sha256(token),
		apiKeyId
	});
	if (!session || Date.now() - session.lastSeenAt.getTime() > SESSION_IDLE_MS) {
		return null;
	}
	const user = await collections.users.findOne({ _id: session.userId });
	if (!user) {
		return null;
	}
	await collections.posOperatorSessions.updateOne(
		{ _id: session._id },
		{ $set: { lastSeenAt: new Date() } }
	);
	return operatorOf(user);
}

export async function closeOperatorSession(token: string | undefined): Promise<void> {
	if (token) {
		await collections.posOperatorSessions.deleteOne({ tokenHash: sha256(token) });
	}
}
