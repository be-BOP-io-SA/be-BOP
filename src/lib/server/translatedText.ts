/**
 * Projection of a translatable text field that falls back on the main text when the
 * translation is missing or empty.
 *
 * An empty translation means "not translated yet", not "show nothing": the default CMS
 * pages long shipped every locale with a title and an empty content, so a merchant who
 * filled in the main content saw a blank zone in every other language.
 */
export function translatedText(language: string, field: string) {
	const translation = `$translations.${language}.${field}`;

	return {
		$cond: [{ $eq: [{ $ifNull: [translation, ''] }, ''] }, `$${field}`, translation]
	};
}
