import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { apiV1Handler, apiV1OptionsHandler } from '$lib/server/api/v1/handler';
import type { HealthBody } from '$lib/server/api/v1/sheets/health';

export { trailingSlash } from '$lib/server/api/v1/trailing-slash';
export const OPTIONS: RequestHandler = apiV1OptionsHandler;

export const GET: RequestHandler = apiV1Handler(async () => {
	const body: HealthBody = { ok: true, version: 'v1' };
	return json(body);
});
