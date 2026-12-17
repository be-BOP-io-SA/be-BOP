import { afterEach, describe, expect, it, vi } from 'vitest';
import { ignoreUnhandledRejectionsOnce } from './unhandled-rejection';

const registeredKey = Symbol.for('be-bop.ignoreUnhandledRejections');

let listenersBefore: unknown[] = [];

afterEach(() => {
	for (const listener of process.listeners('unhandledRejection')) {
		if (!listenersBefore.includes(listener)) {
			process.removeListener('unhandledRejection', listener);
		}
	}
	delete (globalThis as unknown as Record<symbol, boolean>)[registeredKey];
	listenersBefore = [];
});

describe('ignoreUnhandledRejectionsOnce', () => {
	it('adds a single unhandledRejection listener across module re-evaluations', async () => {
		listenersBefore = process.listeners('unhandledRejection');
		const before = process.listenerCount('unhandledRejection');

		ignoreUnhandledRejectionsOnce();
		vi.resetModules();
		(await import('./unhandled-rejection')).ignoreUnhandledRejectionsOnce();
		vi.resetModules();
		(await import('./unhandled-rejection')).ignoreUnhandledRejectionsOnce();

		expect(process.listenerCount('unhandledRejection')).toBe(before + 1);
	});
});
