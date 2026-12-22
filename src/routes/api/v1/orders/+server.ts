import { json, type RequestHandler } from '@sveltejs/kit';
import { apiV1Handler, apiV1OptionsHandler } from '$lib/server/api/v1/handler';
import { requireApiKey } from '$lib/server/api/v1/auth';
import { apiError } from '$lib/server/api/v1/errors';
import { ordersWriteRequestSchema } from '$lib/server/api/v1/schemas/orders-write';
import { writeBatch } from '$lib/server/api/v1/orders/writeBatch';
import { listOrders } from '$lib/server/api/v1/orders/listPaid';
import { ORDER_LISTING_QUERY } from '$lib/server/api/v1/orders/listingQuery';
import { parseApiQuery } from '$lib/server/api/v1/query';
import { listOrdersSheet, type OrdersBody } from '$lib/server/api/v1/sheets/orders';
import { postOrdersSheet } from '$lib/server/api/v1/sheets/ordersWrite';
import { checkRateLimit } from '$lib/server/rateLimit';

export { trailingSlash } from '$lib/server/api/v1/trailing-slash';
export const OPTIONS: RequestHandler = apiV1OptionsHandler;

export const GET: RequestHandler = apiV1Handler(async (event) => {
	const apiKeyOrError = await requireApiKey(event, listOrdersSheet.scope);
	if (apiKeyOrError instanceof Response) {
		return apiKeyOrError;
	}
	const apiKey = apiKeyOrError;

	const limit = checkRateLimit(apiKey._id.toString(), 'api.v1.orders.read', 60, { minutes: 1 });
	if (limit.limited) {
		return apiError(429, 'RATE_LIMITED', 'Too many requests for this API key', undefined, {
			'Retry-After': String(limit.retryAfterSeconds)
		});
	}

	const query = parseApiQuery(event.url, ORDER_LISTING_QUERY);
	if ('error' in query) {
		return query.error;
	}
	const result = await listOrders({
		...query.data,
		apiKeyId: apiKey._id,
		ownOrdersOnly: apiKey.ownOrdersOnly
	});
	if ('error' in result) {
		return apiError(400, 'VALIDATION_ERROR', result.error.message, {
			field: result.error.field
		});
	}

	const body: OrdersBody = { ok: true, orders: result.orders, page: result.page };
	return json(body);
});

export const POST: RequestHandler = apiV1Handler(async (event) => {
	const { request, locals } = event;
	const apiKeyOrError = await requireApiKey(event, postOrdersSheet.scope);
	if (apiKeyOrError instanceof Response) {
		return apiKeyOrError;
	}
	const apiKey = apiKeyOrError;

	const limit = checkRateLimit(apiKey._id.toString(), 'api.v1.orders.write', 60, { minutes: 1 });
	if (limit.limited) {
		return apiError(429, 'RATE_LIMITED', 'Too many requests for this API key', undefined, {
			'Retry-After': String(limit.retryAfterSeconds)
		});
	}

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return apiError(400, 'VALIDATION_ERROR', 'Request body must be JSON');
	}

	const parsed = ordersWriteRequestSchema.safeParse(body);
	if (!parsed.success) {
		return apiError(400, 'VALIDATION_ERROR', 'Invalid orders write payload', parsed.error.format());
	}

	const result = await writeBatch({
		apiKey,
		orders: parsed.data.orders,
		clientIp: locals.clientIp
	});

	return json(result);
});
