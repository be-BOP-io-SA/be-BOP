import { json, type RequestHandler } from '@sveltejs/kit';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { apiV1Handler, apiV1OptionsHandler } from '$lib/server/api/v1/handler';
import { requireApiKey } from '$lib/server/api/v1/auth';
import { apiError } from '$lib/server/api/v1/errors';
import { operatorFromBadge, operatorFromPin } from '$lib/server/arm-pos';
import { POS_ACTIONS } from '$lib/types/PosAction';
export { trailingSlash } from '$lib/server/api/v1/trailing-slash';

export const OPTIONS: RequestHandler = apiV1OptionsHandler;

/**
 * Whether an operator may take an action: leaving the locked service mode, or a manager allowing
 * what the signed-in operator may not. The operator is named, and proves it with a PIN or a badge.
 */
export const POST: RequestHandler = apiV1Handler(async (event) => {
	const apiKeyOrError = await requireApiKey(event, 'pos:read');
	if (apiKeyOrError instanceof Response) {
		return apiKeyOrError;
	}

	const parsed = z
		.union([
			z.object({
				action: z.enum(POS_ACTIONS),
				operatorId: z.string().refine((id) => ObjectId.isValid(id)),
				badge: z.string().min(1).max(100)
			}),
			z.object({
				action: z.enum(POS_ACTIONS),
				operatorId: z.string().refine((id) => ObjectId.isValid(id)),
				pin: z.string().max(8)
			})
		])
		.safeParse(await event.request.json().catch(() => null));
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

	return json({
		allowed: true,
		operator: { id: operator._id.toHexString(), alias: operator.alias }
	});
});
