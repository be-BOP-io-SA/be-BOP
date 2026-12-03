import { error } from '@sveltejs/kit';
import { ObjectId } from 'mongodb';
import { collections } from '$lib/server/database';
import { terminalTicketText } from '$lib/server/pos-sessions';
import { requireZHistory } from '../access.server';

/** The Z ticket of a closed till session, as the terminal printed it at the closing. */
export async function load(event) {
	await requireZHistory(event);
	const session = ObjectId.isValid(event.params.id)
		? await collections.posSessions.findOne({
				_id: new ObjectId(event.params.id),
				status: 'closed'
		  })
		: null;
	if (!session) {
		throw error(404, 'Till session not found.');
	}
	return {
		closedAt: session.closedAt ?? session.openedAt,
		ticket: await terminalTicketText(session, 'Z', event.locals.language)
	};
}
