<script lang="ts">
	import { useI18n } from '$lib/i18n';

	export let data;
	export let form;

	const { t, locale } = useI18n();

	// A PIN drawn at random, shown in clear so that it can be given to the operator.
	let pins: Record<string, string> = {};
	let generatedPins: Record<string, boolean> = {};
	function generatePin(userId: string) {
		const digits = crypto.getRandomValues(new Uint32Array(6));
		pins[userId] = Array.from(digits, (n) => String(n % 10)).join('');
		generatedPins[userId] = true;
	}
</script>

<h1 class="text-3xl">{t('admin.armPos.title')}</h1>

<p>{t('admin.armPos.intro')}</p>

<h2 class="text-2xl">{t('admin.armPos.rolesTitle')}</h2>
<p class="text-sm">{t('admin.armPos.superAdminNote')}</p>

{#each data.roles as role}
	<form
		method="post"
		action="?/roleActions"
		class="flex flex-wrap gap-3 items-center border-b py-2"
	>
		<input type="hidden" name="roleId" value={role._id} />
		<span class="font-semibold w-40">{role.name}</span>
		{#each data.actions as action}
			<label class="checkbox-label">
				<input
					type="checkbox"
					class="form-checkbox"
					name="posActions"
					value={action}
					checked={role.posActions.includes(action)}
				/>
				{t(`admin.armPos.actions.${action}`)}
			</label>
		{/each}
		<button type="submit" class="btn btn-black ml-auto">{t('admin.action.save')}</button>
	</form>
{/each}

<h2 class="text-2xl">{t('admin.armPos.operatorsTitle')}</h2>

{#each data.users as user}
	<section class="border-b py-3 flex flex-col gap-2">
		<p class="font-semibold">
			{user.name}
			<span class="text-sm opacity-70"
				>({user.roleId}){user.disabled ? ' · ' + t('admin.armPos.disabled') : ''}</span
			>
		</p>
		<!-- An account disabled in ARM is disabled on terminals too, and is enabled again in ARM. -->
		<div class="flex flex-wrap gap-2 items-center text-sm">
			<span>
				{t('admin.armPos.terminals')}
				{t(user.disabled || user.posDisabled ? 'admin.armPos.disabled' : 'admin.armPos.active')}
			</span>
			{#if !user.disabled}
				<form method="post" action="?/posAccess">
					<input type="hidden" name="userId" value={user._id} />
					<input type="hidden" name="disabled" value={user.posDisabled ? 'false' : 'true'} />
					<button type="submit" class="underline">
						{user.posDisabled ? t('admin.armPos.enable') : t('admin.armPos.disable')}
					</button>
				</form>
			{/if}
		</div>
		<div class="flex flex-wrap gap-2 items-end">
			<form method="post" action="?/pin" class="flex gap-2 items-end">
				<input type="hidden" name="userId" value={user._id} />
				<label class="form-label">
					{user.hasPin ? t('admin.armPos.changePin') : t('admin.armPos.setPin')}
					<input
						type={generatedPins[user._id] ? 'text' : 'password'}
						name="pin"
						class="form-input"
						inputmode="numeric"
						pattern="\d{'{'}4,12{'}'}"
						maxlength="12"
						autocomplete="new-password"
						bind:value={pins[user._id]}
						required
					/>
				</label>
				<button type="button" class="btn btn-gray" on:click={() => generatePin(user._id)}>
					{t('admin.armPos.generatePin')}
				</button>
				<button type="submit" class="btn btn-black">{t('admin.action.save')}</button>
			</form>
			{#if user.hasPin}
				<form method="post" action="?/clearPin">
					<input type="hidden" name="userId" value={user._id} />
					<button type="submit" class="btn btn-red">{t('admin.armPos.clearPin')}</button>
				</form>
			{/if}
		</div>
		{#if form && 'error' in form && form.userId === user._id}
			<p class="text-red-500 text-sm">{t('admin.armPos.pinInvalid')}</p>
		{/if}
		{#if user.badge}
			<div class="flex flex-wrap gap-2 items-center text-sm">
				<span>{t('admin.armPos.badge')}</span>
				<code>{user.badge.prefix}…</code>
				<span>{new Date(user.badge.createdAt).toLocaleDateString($locale)}</span>
				<span>{user.badge.suspended ? t('admin.armPos.suspended') : t('admin.armPos.active')}</span>
				<form method="post" action="?/suspendBadge">
					<input type="hidden" name="userId" value={user._id} />
					<input type="hidden" name="suspended" value={user.badge.suspended ? 'false' : 'true'} />
					<button type="submit" class="underline">
						{user.badge.suspended ? t('admin.armPos.reactivate') : t('admin.armPos.suspend')}
					</button>
				</form>
				<form method="post" action="?/removeBadge">
					<input type="hidden" name="userId" value={user._id} />
					<button type="submit" class="underline text-red-500">{t('admin.armPos.remove')}</button>
				</form>
			</div>
		{/if}
	</section>
{/each}
