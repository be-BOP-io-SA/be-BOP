import type { RequestHandler } from '@sveltejs/kit';
import { apiV1Handler, apiV1OptionsHandler } from '$lib/server/api/v1/handler';
import { requireApiKey } from '$lib/server/api/v1/auth';
import { apiError } from '$lib/server/api/v1/errors';
import { jsonWithETag } from '$lib/server/api/v1/validators';
import { getCatalogProduct } from '$lib/server/api/v1/catalog/listProducts';
import { catalogLanguageParam } from '$lib/server/api/v1/catalog/listingQuery';
import { parseApiQuery } from '$lib/server/api/v1/query';
import { parsePictureOptions } from '$lib/server/api/v1/catalog/pictureOptions';
import { getCatalogProductSheet, type CatalogProductBody } from '$lib/server/api/v1/sheets/catalog';
import { checkRateLimit } from '$lib/server/rateLimit';
import { runtimeConfig } from '$lib/server/runtime-config';
import type { LanguageKey } from '$lib/translations';

export { trailingSlash } from '$lib/server/api/v1/trailing-slash';
export const OPTIONS: RequestHandler = apiV1OptionsHandler;

export const GET: RequestHandler = apiV1Handler(async (event) => {
	const apiKeyOrError = await requireApiKey(event, getCatalogProductSheet.scope);
	if (apiKeyOrError instanceof Response) {
		return apiKeyOrError;
	}
	const apiKey = apiKeyOrError;

	const limit = checkRateLimit(apiKey._id.toString(), 'api.v1.catalog.read', 120, { minutes: 1 });
	if (limit.limited) {
		return apiError(429, 'RATE_LIMITED', 'Too many requests for this API key', undefined, {
			'Retry-After': String(limit.retryAfterSeconds)
		});
	}

	const query = parseApiQuery(event.url, { lang: catalogLanguageParam });
	if ('error' in query) {
		return query.error;
	}
	const language = query.data.lang ?? (runtimeConfig.defaultLanguage as LanguageKey);
	// apiV1Handler hands back a generic RequestEvent, so params are Partial — the router
	// never matches this route without an id, but narrow it instead of asserting.
	const picture = parsePictureOptions(
		event.url.searchParams.get('picture') ?? undefined,
		event.url.searchParams.get('sizes') ?? undefined
	);
	if ('error' in picture) {
		return apiError(400, 'VALIDATION_ERROR', picture.error.message, {
			field: picture.error.field
		});
	}

	const id = event.params.id;
	const product = id ? await getCatalogProduct(id, language, picture.options) : null;
	if (!product) {
		return apiError(404, 'NOT_FOUND', 'Product not found');
	}
	const body: CatalogProductBody = { ok: true, language, product };
	return jsonWithETag(body, event.request);
});
