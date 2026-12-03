import { browser } from '$app/environment';
import { writable } from 'svelte/store';

const initialValue = browser
	? (window.localStorage.getItem('theme') as 'light' | 'dark' | 'system') ??
	  (document.documentElement.dataset.theme as 'light' | 'dark' | 'system') ??
	  'light'
	: 'light';

const theme = writable<'light' | 'dark' | 'system'>(initialValue);

let current = initialValue;

theme.subscribe((value) => {
	if (!browser) {
		return;
	}

	current = value;
	window.localStorage.setItem('theme', value);

	if (value === 'light') {
		document.querySelector('html')?.classList.remove('dark');
	} else if (value === 'dark') {
		document.querySelector('html')?.classList.add('dark');
	} else if (value === 'system') {
		if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
			document.querySelector('html')?.classList.add('dark');
		} else {
			document.querySelector('html')?.classList.remove('dark');
		}
	}
});

// The system theme follows the device as soon as its setting changes, without reloading the page.
if (browser) {
	window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (event) => {
		if (current === 'system') {
			document.querySelector('html')?.classList.toggle('dark', event.matches);
		}
	});
}

export default theme;
