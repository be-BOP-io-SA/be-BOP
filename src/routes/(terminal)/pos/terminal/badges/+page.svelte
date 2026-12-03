<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { deserialize } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { useI18n } from '$lib/i18n';

	export let data;

	const { t, locale } = useI18n();
	const tb = (key: string, params?: Record<string, string>) =>
		t(`pos.terminal.badgeAdmin.${key}`, params);

	// The NFC module of the be-BOP-pos app; a browser has none.
	type NfcTag = { uid: string; text: string | null; uri?: string | null };
	type NfcBridge = {
		readNfc(): Promise<NfcTag>;
		writeNfc(text: string): Promise<NfcTag>;
		eraseNfc?(): Promise<NfcTag>;
		cancelNfc(): Promise<unknown>;
	};
	let nfc: NfcBridge | undefined;
	let mounted = false;
	onMount(() => {
		nfc = (window as unknown as { bebopPos?: NfcBridge }).bebopPos;
		mounted = true;
	});

	type Operator = (typeof data.operators)[number];
	type Owner = { alias: string; writtenAt: string; suspended: boolean };

	let screen: 'home' | 'chooseOperator' | 'waiting' | 'confirmOverwrite' = 'home';
	/** The card read before writing, when it already holds a badge and awaits confirmation. */
	let overwrite: { operator: Operator; card: NfcTag } | null = null;
	let prompt = '';
	let message = '';
	let failure = '';

	const formatDate = (date: Date | string) => new Date(date).toLocaleDateString($locale);

	async function post<T>(action: string, fields: Record<string, string>): Promise<T> {
		const body = new FormData();
		for (const [name, value] of Object.entries(fields)) {
			body.set(name, value);
		}
		const response = await fetch(`?/${action}`, {
			method: 'POST',
			body,
			headers: { accept: 'application/json', 'x-sveltekit-action': 'true' }
		});
		const result = deserialize(await response.text());
		if (result.type !== 'success') {
			throw new Error(`${action} failed`);
		}
		return result.data as T;
	}

	const NFC_FAILURES: Record<string, string> = {
		cancelled: '',
		nfc_disabled: 'nfcDisabled',
		nfc_unavailable: 'nfcUnavailable',
		nfc_not_writable: 'notWritable'
	};

	/** Waits for the next card; null when it was canceled or could not be read or written. */
	async function nextCard(text: string, call: () => Promise<NfcTag>): Promise<NfcTag | null> {
		screen = 'waiting';
		prompt = text;
		message = '';
		failure = '';
		try {
			return await call();
		} catch (err) {
			const key = NFC_FAILURES[(err as { code?: string }).code ?? ''] ?? 'failed';
			failure = key ? tb(key) : '';
			return null;
		} finally {
			screen = 'home';
		}
	}

	/** Runs a flow with the app's NFC module; a refusal of the server ends it with a message. */
	async function run(flow: (bridge: NfcBridge) => Promise<void>) {
		if (!nfc) {
			return;
		}
		try {
			await flow(nfc);
		} catch {
			screen = 'home';
			failure = tb('failed');
		}
	}

	const readBadge = () =>
		run(async (bridge) => {
			const tag = await nextCard(tb('present'), () => bridge.readNfc());
			if (!tag) {
				return;
			}
			if (!tag.text) {
				message = tb('emptyCard');
				return;
			}
			const { owner } = await post<{ owner: Owner | null }>('check', { badge: tag.text });
			if (!owner) {
				message = tb('unknown');
				return;
			}
			message = tb(owner.suspended ? 'suspended' : 'active', {
				alias: owner.alias,
				date: formatDate(owner.writtenAt)
			});
		});

	/** Writes a new badge for the operator on the card read just before. */
	async function writeOn(bridge: NfcBridge, operator: Operator, card: NfcTag) {
		const { badge } = await post<{ badge: string }>('prepare', { operatorId: operator.id });
		const tag = await nextCard(tb('presentToWrite'), () => bridge.writeNfc(badge));
		if (!tag) {
			return;
		}
		// The badge counts only on the card that was checked: another one holds a badge nobody owns.
		if (tag.uid !== card.uid) {
			failure = tb('otherCard');
			return;
		}
		// Saved once on the card only: a card that could not be written leaves the old badge working.
		await post('save', { operatorId: operator.id, badge, overwritten: card.text ?? '' });
		message = tb('written', { alias: operator.alias });
		await invalidateAll();
	}

	/**
	 * Reads the card before writing on it: an empty card is written, a badge is written over once
	 * confirmed, anything else is left as it is.
	 */
	const writeBadge = (operator: Operator) =>
		run(async (bridge) => {
			const card = await nextCard(tb('present'), () => bridge.readNfc());
			if (!card) {
				return;
			}
			if (!card.text && !card.uri) {
				await writeOn(bridge, operator, card);
				return;
			}
			const isBadge =
				!card.uri &&
				!!card.text &&
				(await post<{ badge: boolean }>('inspect', { badge: card.text })).badge;
			if (!isBadge) {
				failure = tb('notABadge');
				return;
			}
			overwrite = { operator, card };
			screen = 'confirmOverwrite';
		});

	function confirmOverwrite() {
		const pending = overwrite;
		overwrite = null;
		screen = 'home';
		if (pending) {
			run((bridge) => writeOn(bridge, pending.operator, pending.card));
		}
	}

	const eraseBadge = () =>
		run(async (bridge) => {
			const erase = bridge.eraseNfc;
			if (!erase) {
				return;
			}
			const tag = await nextCard(tb('present'), () => bridge.readNfc());
			if (!tag) {
				return;
			}
			// The badge stops opening its profile first, whether or not the card is then emptied.
			let alias: string | null = null;
			if (tag.text) {
				({ alias } = await post<{ alias: string | null }>('revoke', { badge: tag.text }));
			}
			const emptied = await nextCard(tb('presentAgain'), () => erase.call(bridge));
			if (!emptied) {
				if (alias) {
					failure = tb('revokedNotEmptied', { alias });
				}
				return;
			}
			message = alias ? tb('revoked', { alias }) : tb('emptied');
			await invalidateAll();
		});

	onDestroy(() => {
		if (screen === 'waiting') {
			nfc?.cancelNfc().catch(() => undefined);
		}
	});
</script>

<main class="flex-1 flex flex-col items-center justify-center gap-4 p-4 w-full max-w-sm mx-auto">
	<h1 class="text-2xl">{t('pos.terminal.badges')}</h1>

	{#if mounted && !nfc}
		<p class="text-center">{tb('appOnly')}</p>
	{:else if screen === 'waiting'}
		<p class="text-xl text-center" role="status">{prompt}</p>
		<button
			type="button"
			class="btn pos-secondary w-full text-xl py-4"
			on:click={() => nfc?.cancelNfc().catch(() => undefined)}
		>
			{tb('cancel')}
		</button>
	{:else if screen === 'confirmOverwrite' && overwrite}
		<p class="text-xl text-center" role="alert">
			{tb('overwriteWarning', { alias: overwrite.operator.alias })}
		</p>
		<button type="button" class="btn pos-cta w-full text-xl py-4" on:click={confirmOverwrite}>
			{tb('overwrite')}
		</button>
		<button
			type="button"
			class="btn pos-secondary w-full text-xl py-4"
			on:click={() => {
				overwrite = null;
				screen = 'home';
			}}
		>
			{tb('cancel')}
		</button>
	{:else if screen === 'chooseOperator'}
		<p class="text-xl">{tb('chooseOperator')}</p>
		{#each data.operators as operator}
			<button
				type="button"
				class="btn pos-secondary w-full flex flex-col py-3"
				on:click={() => writeBadge(operator)}
			>
				<span class="text-xl">{operator.alias}</span>
				<span class="text-sm">
					{operator.badgeWrittenAt
						? tb('replaces', { date: formatDate(operator.badgeWrittenAt) })
						: tb('noBadge')}
				</span>
			</button>
		{/each}
		<button type="button" class="underline" on:click={() => (screen = 'home')}>
			{t('pos.terminal.back')}
		</button>
	{:else}
		{#if failure}
			<p class="text-red-500 text-center" role="alert">{failure}</p>
		{/if}
		{#if message}
			<p class="text-xl text-center" role="status">{message}</p>
		{/if}
		<button type="button" class="btn pos-cta w-full text-xl py-4" on:click={readBadge}>
			{tb('read')}
		</button>
		<button
			type="button"
			class="btn pos-secondary w-full text-xl py-4"
			on:click={() => {
				message = '';
				failure = '';
				screen = 'chooseOperator';
			}}
		>
			{tb('write')}
		</button>
		{#if nfc?.eraseNfc}
			<button type="button" class="btn pos-secondary w-full text-xl py-4" on:click={eraseBadge}>
				{tb('erase')}
			</button>
		{/if}
	{/if}
</main>
