import { collections } from '$lib/server/database';
import { requireZHistory } from './access.server';

/** The till sessions already closed, the latest first, each with its Z ticket. */
export async function load(event) {
	await requireZHistory(event);
	const sessions = await collections.posSessions
		.find({ status: 'closed' })
		.sort({ closedAt: -1 })
		.limit(100)
		.toArray();
	return {
		sessions: sessions.map((session) => ({
			id: session._id.toHexString(),
			closedAt: session.closedAt ?? session.openedAt,
			closedBy: session.closedBy?.userAlias || session.closedBy?.userLogin || ''
		}))
	};
}
