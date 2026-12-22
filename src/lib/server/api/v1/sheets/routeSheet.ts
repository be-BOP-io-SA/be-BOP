import type { ZodType } from 'zod';
import type { ApiV1Scope } from '$lib/types/ApiV1';

export type JsonObject = { [key: string]: unknown };

/**
 * What a body looks like: the zod schema the code already holds, when there is one, and what zod
 * cannot say (an example, a rule that crosses fields) written by hand in `patch`, merged over the
 * generated schema. `ref` names a schema the document defines once and shares.
 */
export type SchemaSpec = ZodType | { zod: ZodType; patch: JsonObject } | { ref: string };

export type ResponseSpec = {
	description: string;
	/** Absent: the answer has no body worth describing. */
	schema?: SchemaSpec;
	contentType?: string;
	headers?: JsonObject;
	example?: unknown;
};

export type ParameterSpec = {
	name: string;
	in: 'query' | 'path' | 'header';
	required?: boolean;
	schema: JsonObject;
	description?: string;
};

/**
 * Everything the API document says about one operation, and the one place the route reads what it
 * must agree with: the right a key needs comes from here, so the route and the document cannot say
 * two things.
 */
export type RouteSheet = {
	/** As the document writes it: `/api/v1/orders/{orderId}/labels`. */
	path: string;
	method: 'get' | 'post';
	operationId: string;
	tags: string[];
	summary: string;
	description?: string;
	/** The right the key must have. Absent: the operation takes no key. */
	scope?: ApiV1Scope;
	parameters?: ParameterSpec[];
	requestBody?: { schema: SchemaSpec; example?: unknown };
	/**
	 * What each `data:` frame of an event stream carries. The document says it in words; the tests
	 * check the real frames against it.
	 */
	eventData?: SchemaSpec;
	/** By status code. */
	responses: Record<string, ResponseSpec>;
};
