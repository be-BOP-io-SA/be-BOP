import { error, fail, type Cookies } from '@sveltejs/kit';
import { ObjectId } from 'mongodb';
import { POS_OPERATOR_COOKIE, terminalKeyOf } from '$lib/server/api/pos-terminal';
import {
	badgeCandidates,
	badgeOwner,
	isValidBadge,
	newBadgeIdentifier,
	operatorOfSession,
	removePosBadge,
	setPosBadge
} from '$lib/server/arm-pos';

/** Only the super-admin, signed in on a paired terminal, reads, writes and empties badges. */
async function requireSuperAdmin(event: { request: Request; cookies: Cookies }) {
	const apiKey = await terminalKeyOf(event);
	if (!apiKey) {
		throw error(401, 'This device is not paired with the shop, or it was revoked.');
	}
	const operator = await operatorOfSession(event.cookies.get(POS_OPERATOR_COOKIE), apiKey._id);
	if (!operator?.superAdmin) {
		throw error(403, 'Only the super-admin manages badges.');
	}
}

/** The operator a badge is written for: a user who may sign in on a terminal. */
async function candidate(value: FormDataEntryValue | null) {
	const id = String(value ?? '');
	if (!ObjectId.isValid(id)) {
		return null;
	}
	return (await badgeCandidates()).find((c) => c._id.equals(id)) ?? null;
}

export async function load(event) {
	await requireSuperAdmin(event);
	return {
		operators: (await badgeCandidates()).map((c) => ({
			id: c._id.toHexString(),
			alias: c.alias,
			badgeWrittenAt: c.badgeWrittenAt
		}))
	};
}

export const actions = {
	/** Whose badge a card holds. */
	async check(event) {
		await requireSuperAdmin(event);
		const owner = await badgeOwner(String((await event.request.formData()).get('badge') ?? ''));
		return {
			owner: owner && {
				alias: owner.alias,
				writtenAt: owner.writtenAt,
				suspended: owner.suspended
			}
		};
	},

	/**
	 * Whether a card that is not empty holds a badge, before writing over it. Its owner is not
	 * given: whoever writes a badge on someone else's card does not learn whose it was.
	 */
	async inspect(event) {
		await requireSuperAdmin(event);
		return { badge: isValidBadge(String((await event.request.formData()).get('badge') ?? '')) };
	},

	/** A new badge for the card about to be written; it counts only once written (`save`). */
	async prepare(event) {
		await requireSuperAdmin(event);
		const operator = await candidate((await event.request.formData()).get('operatorId'));
		if (!operator) {
			return fail(400, { error: 'unknownOperator' as const });
		}
		return { badge: newBadgeIdentifier() };
	},

	/**
	 * The card holds the new badge: it replaces the operator's previous one. The badge it was
	 * written over, if any, no longer opens anyone's profile.
	 */
	async save(event) {
		await requireSuperAdmin(event);
		const data = await event.request.formData();
		const operator = await candidate(data.get('operatorId'));
		const badge = String(data.get('badge') ?? '');
		if (!operator || !isValidBadge(badge)) {
			return fail(400, { error: 'unknownOperator' as const });
		}
		const previousOwner = await badgeOwner(String(data.get('overwritten') ?? ''));
		if (previousOwner && !previousOwner.userId.equals(operator._id)) {
			await removePosBadge(previousOwner.userId);
		}
		await setPosBadge(operator._id, badge);
		return { alias: operator.alias };
	},

	/** The badge a card holds stops opening its profile, before the card is emptied. */
	async revoke(event) {
		await requireSuperAdmin(event);
		const owner = await badgeOwner(String((await event.request.formData()).get('badge') ?? ''));
		if (owner) {
			await removePosBadge(owner.userId);
		}
		return { alias: owner?.alias ?? null };
	}
};
