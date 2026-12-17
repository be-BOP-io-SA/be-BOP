import { collections } from '$lib/server/database';
import { runtimeConfig } from '$lib/server/runtime-config';
import { userIdentifier, userQuery } from '$lib/server/user';

export const load = async ({ locals }) => {
	await collections.carts.deleteMany(userQuery(userIdentifier(locals)));

	return {
		timeoutSeconds: runtimeConfig.customerTouchInterface?.timeoutDroppedSeconds ?? 30
	};
};
