import { error, type Cookies } from '@sveltejs/kit';
import { POS_OPERATOR_COOKIE, terminalKeyOf } from '$lib/server/api/pos-terminal';
import { operatorOfSession } from '$lib/server/arm-pos';
import { runtimeConfig } from '$lib/server/runtime-config';

/** Only an operator with the right to read the history of the Z tickets opens it. */
export async function requireZHistory(event: { request: Request; cookies: Cookies }) {
	if (!runtimeConfig.posSession.enabled) {
		throw error(404, 'Till sessions are not enabled.');
	}
	const apiKey = await terminalKeyOf(event);
	if (!apiKey) {
		throw error(401, 'This device is not paired with the shop, or it was revoked.');
	}
	const operator = await operatorOfSession(event.cookies.get(POS_OPERATOR_COOKIE), apiKey._id);
	if (!operator?.actions.includes('zHistory')) {
		throw error(403, 'You are not allowed to read the Z tickets.');
	}
}
