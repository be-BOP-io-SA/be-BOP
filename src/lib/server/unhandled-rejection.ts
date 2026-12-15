const registeredKey = Symbol.for('be-bop.ignoreUnhandledRejections');

export function ignoreUnhandledRejectionsOnce(): void {
	const flags = globalThis as unknown as Record<symbol, boolean>;
	if (flags[registeredKey]) {
		return;
	}
	flags[registeredKey] = true;
	process.on('unhandledRejection', () => {
		// Happens because nostr-relaypool doesn't handle websocket upgrade errors for example
	});
}
