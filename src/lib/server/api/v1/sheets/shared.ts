import { z } from 'zod';
import { API_V1_ERROR_CODES } from '$lib/types/ApiV1';
import type { ApiErrorBody } from '../errors';
import type { SchemaSpec } from './routeSheet';

/** Name under which the document defines the body of every refusal once. */
export const ERROR_ENVELOPE = 'ErrorEnvelope';

export const errorEnvelopeSchema = z.object({
	error: z.object({
		code: z.enum(API_V1_ERROR_CODES),
		message: z.string(),
		// `ApiErrorBody` says `unknown`; every refusal that carries details carries an object.
		details: z.record(z.unknown()).optional()
	})
});

export const answersWithAnErrorEnvelope: z.infer<typeof errorEnvelopeSchema> extends ApiErrorBody
	? true
	: never = true;

export const errorEnvelope: SchemaSpec = { ref: ERROR_ENVELOPE };
