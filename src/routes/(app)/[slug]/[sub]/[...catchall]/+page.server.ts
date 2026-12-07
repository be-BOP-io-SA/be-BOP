import { cmsFromContent } from '$lib/server/cms';
import { collections } from '$lib/server/database';
import { omit } from '$lib/utils/omit';
import { error } from '@sveltejs/kit';
import { translatedText } from '$lib/server/translatedText';

export async function load({ locals }) {
	const errorPage = await collections.cmsPages.findOne(
		{
			_id: 'error'
		},
		{
			projection: {
				content: translatedText(locals.language, 'content'),
				mobileContent: translatedText(locals.language, 'mobileContent'),
				title: { $ifNull: [`$translations.${locals.language}.title`, '$title'] },
				shortDescription: {
					$ifNull: [`$translations.${locals.language}.shortDescription`, '$shortDescription']
				},
				fullScreen: 1,
				maintenanceDisplay: 1,
				hideFromSEO: 1
			}
		}
	);

	if (errorPage) {
		return {
			cmsPage: omit(errorPage, ['content']),
			cmsData: await cmsFromContent(
				{ desktopContent: errorPage.content, mobileContent: errorPage.mobileContent },
				locals
			),
			layoutReset: errorPage.fullScreen
		};
	} else {
		throw error(404, 'Page not found');
	}
}
