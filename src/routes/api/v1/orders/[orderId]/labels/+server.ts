import { json, type RequestHandler } from '@sveltejs/kit';
import { apiV1Handler, apiV1OptionsHandler } from '$lib/server/api/v1/handler';
import { requireApiKey } from '$lib/server/api/v1/auth';
import { apiError } from '$lib/server/api/v1/errors';
import { addOrderLabelSheet, type LabelsBody } from '$lib/server/api/v1/sheets/ordersWrite';
import { checkRateLimit } from '$lib/server/rateLimit';
import { addOrderLabel } from '$lib/server/api/v1/orders/addLabel';
import { addLabelSchema } from '$lib/server/api/v1/schemas/orders-annotate';
import { reportSuspiciousCall } from '$lib/server/api/suspicious';
import { carriesCssDeclaration, isLabelColor } from '$lib/utils/labelColor';

export { trailingSlash } from '$lib/server/api/v1/trailing-slash';
export const OPTIONS: RequestHandler = apiV1OptionsHandler;

/**
 * Put an order label on an order that already exists.
 *
 * Labels are how the shop sorts its orders after the fact — "to refund", "disputed", "collected".
 * An integrator sees things be-BOP does not, so it gets to say so on the order rather than only in
 * its own database.
 *
 * Repeating the call is safe: the label is added to a set, and the response is the same either way.
 *
 * A key restricted to its own orders gets a 404 for any other order, as if it did not exist.
 */
export const POST: RequestHandler = apiV1Handler(async (event) => {
	const apiKeyOrError = await requireApiKey(event, addOrderLabelSheet.scope);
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

	// Checked before the schema, which refuses the color either way: a declaration in it is not a
	// typo, and the key that sent it is flagged for the shop to look at.
	const sentColor = (body as { color?: unknown } | null)?.color;
	if (typeof sentColor === 'string') {
		const color = sentColor.trim();
		if (!isLabelColor(color) && carriesCssDeclaration(color)) {
			await reportSuspiciousCall(apiKey._id, {
				type: 'labelColorCss',
				call: 'POST /api/v1/orders/{orderId}/labels',
				detail: color
			});
		}
	}

	const parsed = addLabelSchema.safeParse(body);
	if (!parsed.success) {
		return apiError(400, 'VALIDATION_ERROR', 'Invalid label payload', parsed.error.format());
	}

	const { labelId, name, color, icon } = parsed.data;
	const wantedLook = name || color || icon ? { name, color, icon } : undefined;
	const result = await addOrderLabel({
		orderId,
		labelId,
		...(wantedLook && { label: wantedLook }),
		...(apiKey.ownOrdersOnly && { ownedBy: apiKey._id })
	});
	if (!result.ok) {
		return result.reason === 'ORDER_NOT_FOUND'
			? apiError(404, 'NOT_FOUND', 'Order not found')
			: apiError(400, 'VALIDATION_ERROR', `Label id cannot be created: ${labelId}`, { labelId });
	}

	const answer: LabelsBody = {
		ok: true,
		orderId: result.orderId,
		labels: result.labels,
		labelCreated: result.labelCreated
	};
	return json(answer);
});
