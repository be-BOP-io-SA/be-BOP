<script lang="ts">
	import { page } from '$app/stores';
	import CmsDesign from '$lib/components/CmsDesign.svelte';
	import type { cmsFromContent } from '$lib/server/cms';

	export let intro: Awaited<ReturnType<typeof cmsFromContent>> | null;
	let className = '';
	export { className as class };
</script>

{#if intro}
	<div class={className}>
		<CmsDesign
			challenges={intro.challenges}
			tokens={intro.tokens}
			sliders={intro.sliders}
			products={intro.products}
			externalProducts={intro.externalProducts}
			pictures={intro.pictures}
			tags={intro.tags}
			digitalFiles={intro.digitalFiles}
			hasPosOptions={$page.data.hasPosOptions}
			specifications={intro.specifications}
			contactForms={intro.contactForms}
			pageName={$page.data.brandName}
			websiteLink={$page.data.websiteLink}
			brandName={$page.data.brandName}
			sessionEmail={$page.data.email}
			countdowns={intro.countdowns}
			galleries={intro.galleries}
			leaderboards={intro.leaderboards}
			searchlists={intro.searchlists}
			schedules={intro.schedules}
			class="prose max-w-full"
		/>
	</div>
{/if}
