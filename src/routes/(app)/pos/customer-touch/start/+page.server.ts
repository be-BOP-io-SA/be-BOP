import { customerTouchIntro } from '$lib/server/customer-touch-intro';

export const load = async ({ locals }) => {
	return { intro: await customerTouchIntro('touch-intro-2', locals) };
};
