import { describe, expect, it } from 'vitest';
import { mayMatchTypedAddress } from './typedAddressBudget';

// The allowances live in the memory of the process: each test uses its own session and address.
let counter = 0;
const fresh = () => {
	counter += 1;
	return { ip: `203.0.113.${counter}`, sessionId: `session-${counter}` };
};
const addresses = (count: number, prefix = 'person') =>
	Array.from({ length: count }, (_, i) => `${prefix}${i}@example.com`);

describe('mayMatchTypedAddress', () => {
	it('lets a visitor have five different addresses compared, and no sixth', () => {
		const visitor = fresh();
		const answers = addresses(6).map((address) => mayMatchTypedAddress(visitor, address));

		expect(answers).toEqual([true, true, true, true, true, false]);
	});

	it('does not count again an address already counted, in any case', () => {
		const visitor = fresh();
		for (const address of addresses(5)) {
			mayMatchTypedAddress(visitor, address);
		}

		expect(mayMatchTypedAddress(visitor, 'person0@example.com')).toBe(true);
		expect(mayMatchTypedAddress(visitor, '  Person0@Example.com ')).toBe(true);
		expect(mayMatchTypedAddress(visitor, 'person5@example.com')).toBe(false);
	});

	it('does not spend what is left on an address it refuses', () => {
		const visitor = fresh();
		for (const address of addresses(5)) {
			mayMatchTypedAddress(visitor, address);
		}

		expect(mayMatchTypedAddress(visitor, 'refused@example.com')).toBe(false);
		expect(mayMatchTypedAddress(visitor, 'refused@example.com')).toBe(false);
		expect(mayMatchTypedAddress(visitor, 'person1@example.com')).toBe(true);
	});

	it('gives another visitor on another connection their own five', () => {
		const first = fresh();
		for (const address of addresses(6)) {
			mayMatchTypedAddress(first, address);
		}

		expect(mayMatchTypedAddress(fresh(), 'person9@example.com')).toBe(true);
	});

	it('stops a script that starts again with a new session at every address', () => {
		const ip = '198.51.100.7';
		const answers = addresses(17, 'script').map((address, i) =>
			mayMatchTypedAddress({ ip, sessionId: `new-session-${i}` }, address)
		);

		expect(answers.filter(Boolean)).toHaveLength(15);
		expect(answers.slice(15)).toEqual([false, false]);
	});

	it('still counts an address when the visitor has no session or no readable address', () => {
		const sessionOnly = { sessionId: 'session-only' };
		const ipOnly = { ip: '198.51.100.99' };

		expect(addresses(6).map((address) => mayMatchTypedAddress(sessionOnly, address))).toEqual([
			true,
			true,
			true,
			true,
			true,
			false
		]);
		expect(
			addresses(16)
				.map((address) => mayMatchTypedAddress(ipOnly, address))
				.at(-1)
		).toBe(false);
	});
});
