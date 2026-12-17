import { describe, expect, it } from 'vitest';
import { THEME_CSS_FORMAT, themeStylesheetUrl } from './themeStylesheetUrl';

describe('themeStylesheetUrl', () => {
	it('carries the theme change number and the version of the generated CSS', () => {
		expect(themeStylesheetUrl(7)).toBe(`/style/variables.css?v=7.${THEME_CSS_FORMAT}`);
	});

	it('is not the URL a browser cached before the dark selector changed, for any change number', () => {
		for (const changeNumber of [0, 1, 7]) {
			expect(themeStylesheetUrl(changeNumber)).not.toBe(`/style/variables.css?v=${changeNumber}`);
		}
	});

	it('changes with the theme change number, so saving the theme still reloads the file', () => {
		expect(themeStylesheetUrl(7)).not.toBe(themeStylesheetUrl(8));
	});
});
