export interface CustomerTouchInterface {
	enableCustomerLogin: boolean;
	/** Hides the shop name under the logo, at the top of the screens. */
	hideBrandName?: boolean;
	categories?: Array<{
		cmsSlug: string;
		isArchived: boolean;
		label: string;
		position: number;
		slug: string;
	}>;
	timeoutNostrSeconds?: number;
	/** How long the deleted-order screen stays before going back to the welcome screen. */
	timeoutDroppedSeconds?: number;
	welcomeCmsSlug?: string;
}
