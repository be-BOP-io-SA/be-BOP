<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { enhance } from '$app/forms';
	import type { SubmitFunction } from '@sveltejs/kit';
	import { useI18n } from '$lib/i18n';
	import TerminalBrand from './TerminalBrand.svelte';
	import ErrorNotice from './ErrorNotice.svelte';
	import { FRACTION_DIGITS_PER_CURRENCY } from '$lib/types/Currency';
	import { PAYMENT_METHOD_EMOJI } from '$lib/types/Order';

	export let data;
	export let form;

	const { t, locale } = useI18n();

	type Step = 'amount' | 'tip' | 'ref' | 'method';

	// A payment that failed or was canceled comes back with its amount, tip and reference, at the
	// choice of the method: the sale is taken again with another one.
	const retry = data.paired && !data.locked ? data.retry : null;
	const digitsOf = (value: number) =>
		data.paired && !data.locked && value > 0
			? String(Math.round(value * 10 ** FRACTION_DIGITS_PER_CURRENCY[data.currency]))
			: '';
	let step: Step = retry ? 'method' : 'amount';

	// Typed as on a card terminal: each digit shifts in from the right, the last ones are decimals.
	let amountDigits = retry ? digitsOf(retry.amount) : '';
	let tipDigits = retry ? digitsOf(retry.tip) : '';
	let externalRef = retry?.externalRef ?? '';
	const MAX_DIGITS = 12;
	const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '00', '0', 'erase'];

	$: fractionDigits = data.paired && !data.locked ? FRACTION_DIGITS_PER_CURRENCY[data.currency] : 0;
	const valueOf = (digits: string, fd: number) => Number(digits || '0') / 10 ** fd;
	$: amount = valueOf(amountDigits, fractionDigits);
	$: tip = valueOf(tipDigits, fractionDigits);
	$: format = (value: number) =>
		value.toLocaleString($locale, {
			minimumFractionDigits: fractionDigits,
			maximumFractionDigits: fractionDigits
		});

	function press(key: string) {
		const digits = step === 'tip' ? tipDigits : amountDigits;
		let next = digits;
		if (key === 'erase') {
			next = digits.slice(0, -1);
		} else if (digits.length < MAX_DIGITS && !(digits === '' && key.startsWith('0'))) {
			next = (digits + key).slice(0, MAX_DIGITS);
		}
		if (step === 'tip') {
			tipDigits = next;
		} else {
			amountDigits = next;
		}
	}

	// A long press on the erase key clears all that was typed: the amount, or the tip on its step.
	const LONG_PRESS_MS = 500;
	let longEraseTimer: ReturnType<typeof setTimeout> | undefined;
	let longErased = false;
	function startLongErase(key: string) {
		if (key !== 'erase') {
			return;
		}
		longErased = false;
		clearTimeout(longEraseTimer);
		longEraseTimer = setTimeout(() => {
			longErased = true;
			if (step === 'tip') {
				tipDigits = '';
			} else {
				amountDigits = '';
			}
		}, LONG_PRESS_MS);
	}
	function stopLongErase() {
		clearTimeout(longEraseTimer);
	}
	/** A key tapped; the release of a long press on erase does not erase one more digit. */
	function tap(key: string) {
		if (key === 'erase' && longErased) {
			longErased = false;
			return;
		}
		press(key);
	}

	// Tap to Pay does not work on a phone in developer mode: the app says whether it is on, and the
	// card is then not offered.
	let developerMode = false;
	onMount(async () => {
		const bridge = (
			window as unknown as { bebopPos?: { info?(): Promise<{ developerMode?: boolean }> } }
		).bebopPos;
		try {
			developerMode = !!(await bridge?.info?.())?.developerMode;
		} catch {
			developerMode = false;
		}
	});
	$: methods =
		data.paired && !data.locked
			? data.methods.filter((method) => !(developerMode && method === 'card'))
			: [];

	// Continue skips the tip: going back from the reference then returns to the amount.
	let tipSkipped = !retry?.tip;

	// The page stays mounted from one operator to the next: whoever signs in next starts from an
	// empty amount, not from what the previous operator typed.
	$: if (data.paired && data.locked) {
		step = 'amount';
		amountDigits = '';
		tipDigits = '';
		externalRef = '';
		tipSkipped = true;
	}

	// Lock screen (arm-pos): the operator picks their name, then gives their PIN or their badge.
	let operatorId = '';
	let pinDigits = '';
	// A PIN is never kept: the page stays mounted from one operator to the next, so what was typed is
	// forgotten once the terminal is unlocked, and after a refusal.
	$: if (!(data.paired && data.locked)) {
		operatorId = '';
		pinDigits = '';
	}
	$: if (form?.error) {
		pinDigits = '';
	}
	// Signed in: the next operator starts again from the list of profiles, with no PIN typed.
	const unlock: SubmitFunction =
		() =>
		async ({ result, update }) => {
			if (result.type === 'success' || result.type === 'redirect') {
				operatorId = '';
				pinDigits = '';
			}
			await update();
		};
	let badgeForm: HTMLFormElement;
	let badgeInput: HTMLInputElement;
	// The be-BOP-pos app listens for a badge only while the page defines this, and calls it with each
	// badge read: so it exists on the whole locked screen, and every badge read gets an answer.
	type TerminalHooks = { bebopTerminal?: { badge?: (identifier: string) => void } };
	let mounted = false;
	let chooseProfileFirst = false;
	onMount(() => (mounted = true));
	$: chosenOperator =
		data.paired && data.locked ? data.operators.find((o) => o.id === operatorId) : undefined;
	$: badgeHint = chosenOperator?.hasPin ? 'pos.terminal.pinOrBadge' : 'pos.terminal.presentBadge';
	function presentBadge(identifier: string) {
		// Cleared first, so that the same refusal shows again for each badge presented.
		form = null;
		// The badge stands for a password: it opens nothing before its profile is chosen.
		chooseProfileFirst = !operatorId;
		if (operatorId && badgeForm) {
			badgeInput.value = identifier;
			badgeForm.requestSubmit();
		}
	}
	$: if (mounted) {
		const hooks = window as unknown as TerminalHooks;
		if (data.paired && data.locked) {
			hooks.bebopTerminal = { badge: presentBadge };
		} else {
			delete hooks.bebopTerminal;
		}
	}
	onDestroy(() => {
		if (typeof window !== 'undefined') {
			delete (window as unknown as TerminalHooks).bebopTerminal;
		}
	});
	function pressPin(key: string) {
		if (key === 'erase') {
			pinDigits = pinDigits.slice(0, -1);
		} else if (pinDigits.length < 12 && key !== '00') {
			pinDigits += key;
		}
	}

	function back() {
		if (step === 'method') {
			// Leaving the choice of the method forgets the refusal of the last attempt.
			form = null;
		}
		step = step === 'method' ? 'ref' : step === 'ref' && !tipSkipped ? 'tip' : 'amount';
	}
</script>

<main class="flex-1 flex flex-col items-center justify-center gap-6 p-4 body-mainPlan">
	{#if developerMode && data.paired && data.cardConfigured}
		<p class="text-red-500 text-center max-w-sm" role="alert">{t('pos.terminal.developerMode')}</p>
	{/if}

	{#if !data.paired}
		<TerminalBrand server={data.server} />
		<p class="text-xl text-center">{t('pos.terminal.notPaired')}</p>
	{:else if data.locked}
		<TerminalBrand server={data.server} details={false} />
		<p class="text-lg opacity-70">{data.deviceName}</p>
		<form method="post" action="?/unlock" bind:this={badgeForm} class="hidden" use:enhance={unlock}>
			<input type="hidden" name="operatorId" value={operatorId} />
			<input type="hidden" name="badge" bind:this={badgeInput} />
		</form>
		{#if form?.error}
			<p class="text-red-500 text-center" role="alert">
				{t(`pos.terminal.errors.${form.error}`, { alias: chosenOperator?.alias ?? '' })}
			</p>
		{:else if chooseProfileFirst && !operatorId}
			<p class="text-red-500 text-center" role="alert">
				{t('pos.terminal.errors.chooseProfileFirst')}
			</p>
		{/if}
		{#if !operatorId}
			<p class="text-xl">{t('pos.terminal.whoAreYou')}</p>
			{#if data.operators.length}
				<div class="grid grid-cols-2 gap-3 w-full max-w-sm">
					{#each data.operators as operator}
						<button
							type="button"
							class="btn pos-secondary disabled:opacity-30 text-xl py-4"
							on:click={() => {
								operatorId = operator.id;
								pinDigits = '';
								form = null;
							}}
						>
							{operator.alias}
						</button>
					{/each}
				</div>
			{:else}
				<p class="text-center">{t('pos.terminal.noOperator')}</p>
			{/if}
		{:else}
			<form
				method="post"
				action="?/unlock"
				class="flex flex-col items-center gap-4 w-full max-w-sm"
				use:enhance={unlock}
			>
				<p class="text-xl">{chosenOperator?.alias}</p>
				{#if chosenOperator?.hasBadge}
					<p class="text-sm opacity-70">{t(badgeHint)}</p>
				{/if}
				<input type="hidden" name="operatorId" value={operatorId} />
				<input type="hidden" name="pin" value={pinDigits} />
				{#if chosenOperator?.hasPin}
					<output class="text-4xl tracking-widest" aria-label={t('pos.terminal.pin')}>
						{'•'.repeat(pinDigits.length) || '—'}
					</output>
					<div class="grid grid-cols-3 gap-3 w-full">
						{#each KEYS as key}
							<!-- A PIN has no 00: its place stays empty, so that the 0 stays under the 8. -->
							{#if key === '00'}
								<span></span>
							{:else}
								<button
									type="button"
									class="btn pos-key text-2xl py-4"
									on:click={() => pressPin(key)}
									aria-label={key === 'erase' ? t('pos.terminal.erase') : key}
								>
									{key === 'erase' ? '⌫' : key}
								</button>
							{/if}
						{/each}
					</div>
					<button
						type="submit"
						class="btn pos-cta disabled:opacity-30 w-full text-xl py-4"
						disabled={pinDigits.length < 4}
					>
						{t('pos.terminal.signIn')}
					</button>
				{/if}
				<button type="button" class="underline" on:click={() => (operatorId = '')}>
					{t('pos.terminal.back')}
				</button>
			</form>
		{/if}
	{:else if data.tillClosed}
		<!-- Whoever may open the till is sent to its opening page: this operator cannot open it. -->
		<p class="text-xl text-center max-w-sm" role="alert">{t('pos.terminal.tillClosedAskZ')}</p>
	{:else}
		<!-- A refused payment is explained where the method is chosen, and only there. -->
		{#if form?.error && step === 'method'}
			{#if form.error === 'failed'}
				<ErrorNotice detail={'detail' in form ? form.detail ?? '' : ''} />
			{:else}
				<p class="text-red-500 text-center" role="alert">
					{t(`pos.terminal.errors.${form.error}`)}
				</p>
			{/if}
		{/if}

		{#if step === 'amount' || step === 'tip'}
			<label class="flex flex-col items-center gap-2 w-full max-w-sm">
				<span class="text-lg"
					>{step === 'tip' ? t('pos.terminal.tip') : t('pos.terminal.amount')}</span
				>
				<output class="text-5xl font-semibold tabular-nums" aria-live="polite">
					{format(step === 'tip' ? tip : amount)}
					{data.currency}
				</output>
				{#if step === 'tip'}
					<span class="text-sm opacity-70"
						>{t('pos.terminal.amountRecall', {
							amount: `${format(amount)} ${data.currency}`
						})}</span
					>
				{/if}
			</label>
			<div class="grid grid-cols-3 gap-3 w-full max-w-sm">
				{#each KEYS as key}
					<button
						type="button"
						class="btn pos-key text-2xl py-4"
						on:pointerdown={() => startLongErase(key)}
						on:pointerup={stopLongErase}
						on:pointerleave={stopLongErase}
						on:pointercancel={stopLongErase}
						on:contextmenu|preventDefault
						on:click={() => tap(key)}
						aria-label={key === 'erase' ? t('pos.terminal.erase') : key}
					>
						{key === 'erase' ? '⌫' : key}
					</button>
				{/each}
			</div>
			{#if step === 'amount'}
				<button
					type="button"
					class="btn pos-cta disabled:opacity-30 w-full max-w-sm text-xl py-4"
					disabled={amount <= 0 || !methods.length}
					on:click={() => {
						tipDigits = '';
						tipSkipped = true;
						step = 'ref';
					}}
				>
					{t('pos.terminal.continue')}
				</button>
				<button
					type="button"
					class="btn pos-cta2 disabled:opacity-30 w-full max-w-sm text-xl py-4"
					disabled={amount <= 0 || !methods.length}
					on:click={() => {
						tipSkipped = false;
						step = 'tip';
					}}
				>
					{t('pos.terminal.enterTip')}
				</button>
				{#if !data.operator.actions.includes('charge')}
					<p class="text-center" role="alert">{t('pos.terminal.errors.notAllowed')}</p>
				{:else if !methods.length && !data.tillClosed}
					<p class="text-center" role="alert">{t('pos.terminal.noProcessor')}</p>
				{/if}
			{:else}
				<button
					type="button"
					class="btn pos-cta disabled:opacity-30 w-full max-w-sm text-xl py-4"
					on:click={() => (step = 'ref')}
				>
					{tip === 0 ? t('pos.terminal.noTip') : t('pos.terminal.next')}
				</button>
			{/if}
		{:else if step === 'ref'}
			<label class="form-label w-full max-w-sm text-lg">
				{t('pos.terminal.ref')}
				<input
					class="form-input text-2xl"
					type="text"
					maxlength="100"
					autocomplete="off"
					bind:value={externalRef}
				/>
			</label>
			<button
				type="button"
				class="btn pos-cta disabled:opacity-30 w-full max-w-sm text-xl py-4"
				disabled={!externalRef.trim()}
				on:click={() => (step = 'method')}
			>
				{t('pos.terminal.next')}
			</button>
			{#if data.operator.actions.includes('tillDown')}
				<button
					type="button"
					class="btn pos-secondary disabled:opacity-30 w-full max-w-sm text-xl py-4"
					on:click={() => {
						externalRef = '';
						step = 'method';
					}}
				>
					{t('pos.terminal.tillDown')}
				</button>
			{/if}
		{:else}
			<p class="text-lg">
				{t('pos.terminal.totalLine', { amount: `${format(amount + tip)} ${data.currency}` })}
			</p>
			{#if methods.length}
				<!-- Enhanced: a refusal (amount too low for a card…) keeps the amount, to choose another method. -->
				<form
					method="post"
					action="?/pay"
					class="grid grid-cols-2 gap-3 w-full max-w-sm"
					use:enhance={() =>
						({ update }) =>
							update({ reset: false })}
				>
					<input type="hidden" name="amount" value={amount} />
					<input type="hidden" name="tip" value={tip} />
					{#if externalRef.trim()}
						<input type="hidden" name="externalRef" value={externalRef.trim()} />
					{/if}
					{#each methods as method}
						<button
							type="submit"
							name="method"
							value={method}
							class="btn pos-cta disabled:opacity-30 flex flex-col items-center gap-2 text-lg py-5"
						>
							<span class="text-4xl">{PAYMENT_METHOD_EMOJI[method]}</span>
							{method === 'card'
								? t('pos.terminal.methodCardStripe')
								: t(`checkout.paymentMethod.${method}`)}
						</button>
					{/each}
				</form>
			{:else}
				<p class="text-center">{t('pos.terminal.noMethod')}</p>
			{/if}
		{/if}

		{#if step !== 'amount'}
			<button type="button" class="underline" on:click={back}>{t('pos.terminal.back')}</button>
		{/if}
	{/if}
</main>
