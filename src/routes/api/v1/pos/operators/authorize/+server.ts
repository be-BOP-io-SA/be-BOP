import { json, type RequestHandler } from '@sveltejs/kit';
import { ObjectId } from 'mongodb';
import { apiV1Handler, apiV1OptionsHandler } from '$lib/server/api/v1/handler';
import { requireApiKey } from '$lib/server/api/v1/auth';
import { apiError } from '$lib/server/api/v1/errors';
import { operatorFromBadge, operatorFromPin } from '$lib/server/arm-pos';
import { posAuthorizeRequestSchema } from '$lib/server/api/v1/pos/schemas';
import {
	authorizePosOperatorSheet,
	type PosAuthorizeBody
} from '$lib/server/api/v1/sheets/posTerminal';
export { trailingSlash } from '$lib/server/api/v1/trailing-slash';

export const OPTIONS: RequestHandler = apiV1OptionsHandler;

/**
 * Whether an operator may take an action: leaving the locked service mode, or a manager allowing
 * what the signed-in operator may not. The operator is named, and proves it with a PIN or a badge.
 */
export const POST: RequestHandler = apiV1Handler(async (event) => {
	const apiKeyOrError = await requireApiKey(event, authorizePosOperatorSheet.scope);
	if (apiKeyOrError instanceof Response) {
		return apiKeyOrError;
	}

	const parsed = posAuthorizeRequestSchema.safeParse(await event.request.json().catch(() => null));
	if (!parsed.success) {
		return apiError(400, 'VALIDATION_ERROR', 'Send an action, an operatorId, and a pin or a badge');
	}

	const operatorId = new ObjectId(parsed.data.operatorId);
	const operator =
		'badge' in parsed.data
			? await operatorFromBadge(operatorId, parsed.data.badge)
			: await operatorFromPin(operatorId, parsed.data.pin);
	if (!operator) {
		return apiError(401, 'UNAUTHORIZED', 'Wrong PIN, or not the badge of this operator');
	}
	if (!operator.actions.includes(parsed.data.action)) {
		return apiError(403, 'FORBIDDEN', `This operator may not ${parsed.data.action}`);
	}

	const body: PosAuthorizeBody = {
		allowed: true,
		operator: { id: operator._id.toHexString(), alias: operator.alias }
	};
	return json(body);
});
