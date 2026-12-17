import { collections } from '$lib/server/database';
import { cmsFromContent } from '$lib/server/cms';

/**
 * The content of an intro CMS page of the customer touch interface, or null when the page does
 * not exist or is empty, so the kiosk shows nothing rather than an empty box.
 */
export async function customerTouchIntro(slug: string, locals: App.Locals) {
	const cmsPage = await collections.cmsPages.findOne(
		{ _id: slug },
		{
			projection: {
				content: { $ifNull: [`$translations.${locals.language}.content`, '$content'] }
			}
		}
	);
	if (!cmsPage?.content?.trim()) {
		return null;
	}
	return await cmsFromContent({ desktopContent: cmsPage.content }, locals);
}
