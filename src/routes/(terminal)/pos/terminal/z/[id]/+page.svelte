<script lang="ts">
	import { useI18n } from '$lib/i18n';

	export let data;

	const { t, locale } = useI18n();

	const SHORT = { dateStyle: 'short', timeStyle: 'short' } as const;
	$: title = t('pos.terminal.zHistory.closedAt', {
		date: new Date(data.closedAt).toLocaleString($locale, SHORT)
	});
</script>

<main class="flex-1 flex flex-col items-center justify-center gap-4 p-4 body-mainPlan">
	<h1 class="text-2xl">{title}</h1>
	<pre class="whitespace-pre-wrap text-sm w-full max-w-md">{data.ticket}</pre>
	<a href="/pos/terminal/z" class="btn pos-cta w-full max-w-sm text-xl py-4"
		>{t('pos.terminal.back')}</a
	>
</main>
