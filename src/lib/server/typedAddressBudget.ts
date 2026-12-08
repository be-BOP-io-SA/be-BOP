import { createHash } from 'node:crypto';
import { countHit, isRateLimited } from './rateLimit';

/**
 * How many different addresses one browser session, and one network address, may have matched
 * against the shop's lists of addresses (discounts, customers allowed to buy a product).
 *
 * A visitor who is not signed in gets a list's benefit by typing an address at checkout, and the
 * price or the refusal that follows says whether the address is listed. Without a limit, trying
 * addresses one after another would read the list out. The session limit is the one a customer
 * meets; the network one stops a script that starts over with a new session each time, and is wide
 * enough for a few customers sharing one connection.
 */
const PER_SESSION = { max: 5, window: { minutes: 5 } };
const PER_NETWORK_ADDRESS = { max: 15, window: { hours: 1 } };

type Caller = { ip?: string; sessionId?: string };

/**
 * Whether the address typed by this visitor may be matched against the lists, counting it when it
 * is new to them.
 *
 * Asking again about an address already counted costs nothing, so a customer who reloads the page,
 * or sees the price and then orders, is never held back by their own repeats. Past the limit the
 * address is still good for the order: it is only not compared with the lists, so what comes back
 * is the same whether it is listed or not.
 */
export function mayMatchTypedAddress(caller: Caller, address: string): boolean {
	const fingerprint = createHash('sha256').update(address.trim().toLowerCase()).digest('hex');
	const limits = [
		{ id: caller.sessionId && `session:${caller.sessionId}`, ...PER_SESSION },
		{ id: caller.ip, ...PER_NETWORK_ADDRESS }
	];

	const toCount: Array<(typeof limits)[number]> = [];
	for (const limit of limits) {
		if (!limit.id) {
			continue;
		}
		if (isRateLimited(limit.id, `typed-address:${fingerprint}`, 1, limit.window)) {
			continue;
		}
		if (isRateLimited(limit.id, 'typed-addresses', limit.max, limit.window)) {
			return false;
		}
		toCount.push(limit);
	}

	// Counted only once every limit has agreed, so a refusal never uses up what is left.
	for (const limit of toCount) {
		countHit(limit.id, `typed-address:${fingerprint}`, limit.window);
		countHit(limit.id, 'typed-addresses', limit.window);
	}
	return true;
}
