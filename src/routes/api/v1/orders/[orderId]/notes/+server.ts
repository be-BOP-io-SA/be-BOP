import { json, type RequestHandler } from '@sveltejs/kit';
import { apiV1Handler, apiV1OptionsHandler } from '$lib/server/api/v1/handler';
import { requireApiKey } from '$lib/server/api/v1/auth';
import { apiError } from '$lib/server/api/v1/errors';
import { addOrderNoteSheet, type NotesBody } from '$lib/server/api/v1/sheets/ordersWrite';
import { checkRateLimit } from '$lib/server/rateLimit';
import { addOrderNote } from '$lib/server/api/v1/orders/addNote';
import { addNoteSchema } from '$lib/server/api/v1/schemas/orders-annotate';

export { trailingSlash } from '$lib/server/api/v1/trailing-slash';
export const OPTIONS: RequestHandler = apiV1OptionsHandler;

/**
 * Append an employee note to an existing order.
 *
 * The note joins the ones written from the admin, signed with the name of the key. Like them, it is
 * read by the staff only, never by the buyer.
 *
 * A key restricted to its own orders gets a 404 for any other order, as if it did not exist.
 *
 * Unlike a label, a note is appended every time: two identical calls leave two notes, because a
 * repeated remark is a fact about the order, not an accident to swallow.
 */
export const POST: RequestHandler = apiV1Handler(async (event) => {
	const apiKeyOrError = await requireApiKey(event, addOrderNoteSheet.scope);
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

	// apiV1Handler hands back a generic RequestEvent, so params are Partial. Narrow, do not assert.
	const orderId = event.params.orderId;
	if (!orderId) {
		return apiError(404, 'NOT_FOUND', 'Order not found');
	}

	let body: unknown;
	try {
		body = await event.request.json();
	} catch {
		return apiError(400, 'VALIDATION_ERROR', 'Request body must be JSON');
	}

	const parsed = addNoteSchema.safeParse(body);
	if (!parsed.success) {
		return apiError(400, 'VALIDATION_ERROR', 'Invalid note payload', parsed.error.format());
	}

	const result = await addOrderNote({
		orderId,
		content: parsed.data.content,
		keyName: apiKey.name,
		...(apiKey.ownOrdersOnly && { ownedBy: apiKey._id })
	});
	if (!result.ok) {
		return apiError(404, 'NOT_FOUND', 'Order not found');
	}

	const answer: NotesBody = { ok: true, orderId: result.orderId, notes: result.notes };
	return json(answer);
});
