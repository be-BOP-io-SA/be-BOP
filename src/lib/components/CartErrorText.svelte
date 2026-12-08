<script lang="ts">
	import { useI18n } from '$lib/i18n';

	/** Translation key of a cart refusal, from `cartErrorKey` */
	export let key: string;
	export let params: Record<string, string | number> = {};

	const { t } = useI18n();

	// The sign-in refusal links to the login page from its own wording. Every other refusal stays
	// plain text: its parameters must never be read as markup.
	const KEYS_WITH_LINK = new Set(['cart.error.LOGIN_REQUIRED']);
</script>

{#if KEYS_WITH_LINK.has(key)}
	<!-- eslint-disable-next-line svelte/no-at-html-tags -->
	{@html t(key, params)}
{:else}
	{t(key, params)}
{/if}
