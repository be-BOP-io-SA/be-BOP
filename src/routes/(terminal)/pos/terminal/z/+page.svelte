<script lang="ts">
	import { useI18n } from '$lib/i18n';

	export let data;

	const { t, locale } = useI18n();

	const closedAt = (date: Date | string) =>
		t('pos.terminal.zHistory.closedAt', {
			date: new Date(date).toLocaleString($locale, { dateStyle: 'short', timeStyle: 'short' })
		});
</script>

<main class="flex-1 flex flex-col items-center justify-center gap-4 p-4 body-mainPlan">
	<h1 class="text-2xl">{t('pos.terminal.zHistory.title')}</h1>
	{#each data.sessions as session}
		<a
			href="/pos/terminal/z/{session.id}"
			class="btn pos-secondary w-full max-w-sm flex flex-col py-3"
		>
			<span class="text-xl">{closedAt(session.closedAt)}</span>
			{#if session.closedBy}
				<span class="text-sm">
					{t('pos.terminal.zHistory.closedBy', { alias: session.closedBy })}
				</span>
			{/if}
		</a>
	{:else}
		<p>{t('pos.terminal.zHistory.empty')}</p>
	{/each}
	<a href="/pos/terminal" class="btn pos-cta w-full max-w-sm text-xl py-4"
		>{t('pos.terminal.back')}</a
	>
</main>
