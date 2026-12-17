/**
 * Version of the CSS that /style/variables.css generates.
 *
 * The file is served for a year, so a browser only asks again when its URL changes. Raise this number
 * whenever the generated CSS changes: every visitor then gets the new file at the next deploy,
 * instead of when the shop next saves its theme.
 */
export const THEME_CSS_FORMAT = 2;

export function themeStylesheetUrl(themeChangeNumber: number): string {
	return `/style/variables.css?v=${themeChangeNumber}.${THEME_CSS_FORMAT}`;
}
