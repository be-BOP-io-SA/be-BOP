import { runtimeConfig } from '$lib/server/runtime-config';

export const load = async () => {
	return {
		hideBrandName: runtimeConfig.customerTouchInterface?.hideBrandName ?? false
	};
};
