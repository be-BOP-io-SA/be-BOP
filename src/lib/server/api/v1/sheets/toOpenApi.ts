import type { ZodType } from 'zod';
import { ignoreOverride, zodToJsonSchema } from 'zod-to-json-schema';
import type { JsonObject, ResponseSpec, RouteSheet, SchemaSpec } from './routeSheet';

const COMPONENT = '#/components/schemas/';

/** The schemas the document defines once, by the zod definition that stands for each. */
const namesByDefinition = new WeakMap<object, string>();

function isObject(value: unknown): value is JsonObject {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The generator writes a few things differently from the rest of the document without meaning
 * anything else: any value is `{}` where the document says `true`, and an integer above zero is an
 * exclusive bound where the document gives the first value allowed.
 */
function writeAsTheDocumentDoes(node: unknown): unknown {
	if (Array.isArray(node)) {
		return node.map(writeAsTheDocumentDoes);
	}
	if (!isObject(node)) {
		return node;
	}
	const written: JsonObject = {};
	for (const [key, child] of Object.entries(node)) {
		written[key] =
			key === 'additionalProperties' && isObject(child) && !Object.keys(child).length
				? true
				: writeAsTheDocumentDoes(child);
	}
	if (written.type === 'integer') {
		if (written.exclusiveMinimum === true && typeof written.minimum === 'number') {
			written.minimum += 1;
			delete written.exclusiveMinimum;
		}
		if (written.exclusiveMaximum === true && typeof written.maximum === 'number') {
			written.maximum -= 1;
			delete written.exclusiveMaximum;
		}
	}
	return written;
}

function merge(base: unknown, patch: unknown): unknown {
	if (isObject(base) && isObject(patch)) {
		const merged: JsonObject = { ...base };
		for (const [key, value] of Object.entries(patch)) {
			merged[key] = key in base ? merge(base[key], value) : value;
		}
		return merged;
	}
	return patch;
}

/** A zod schema as OpenAPI 3.0 writes it. */
export function zodToOpenApi(schema: ZodType): JsonObject {
	const generated = zodToJsonSchema(schema, {
		target: 'openApi3',
		$refStrategy: 'none',
		// An object that is not strict ignores what it does not know; only `.strict()` refuses it.
		removeAdditionalStrategy: 'strict',
		allowedAdditionalProperties: undefined,
		// Inside another schema, a schema the document names is pointed at, not written again.
		override: (definition, references) => {
			const inner = 'innerType' in definition ? (definition.innerType as ZodType)._def : undefined;
			const wraps =
				(definition as { typeName?: string }).typeName === 'ZodOptional' && inner !== undefined;
			const name =
				namesByDefinition.get(definition) ?? (wraps ? namesByDefinition.get(inner) : undefined);
			if (!name || references.currentPath.length < 2) {
				return ignoreOverride;
			}
			// `.optional()` copies the description of the schema it wraps: only one it was given is said.
			const own = definition.description;
			const said = wraps && own && own !== inner.description ? own : undefined;
			return { $ref: `${COMPONENT}${name}`, ...(said && { description: said }) } as never;
		}
	}) as JsonObject;
	delete generated.$schema;
	return writeAsTheDocumentDoes(generated) as JsonObject;
}

function zodOf(spec: SchemaSpec): ZodType | undefined {
	return 'ref' in spec ? undefined : 'zod' in spec ? spec.zod : spec;
}

/**
 * The schemas the document defines once. Every schema that points at one of them, in a sheet or in
 * another schema, is written as a reference to it.
 */
export function definedSchemas(named: Record<string, SchemaSpec>): Record<string, JsonObject> {
	for (const [name, spec] of Object.entries(named)) {
		const schema = zodOf(spec);
		if (schema) {
			namesByDefinition.set(schema._def, name);
		}
	}
	return Object.fromEntries(Object.entries(named).map(([name, spec]) => [name, schemaOf(spec)]));
}

export function schemaOf(spec: SchemaSpec): JsonObject {
	if ('ref' in spec) {
		return { $ref: `${COMPONENT}${spec.ref}` };
	}
	if ('zod' in spec) {
		return merge(zodToOpenApi(spec.zod), spec.patch) as JsonObject;
	}
	return zodToOpenApi(spec);
}

function responseOf(response: ResponseSpec): JsonObject {
	const { description, schema, contentType = 'application/json', headers, example } = response;
	return {
		description,
		...(headers && { headers }),
		...(schema && {
			content: {
				[contentType]: { schema: schemaOf(schema), ...(example !== undefined && { example }) }
			}
		})
	};
}

export function operationOf(sheet: RouteSheet): JsonObject {
	const security = sheet.scope
		? [{ BearerAuth: [sheet.scope] }, { ApiKeyAuth: [sheet.scope] }]
		: [];
	return {
		tags: sheet.tags,
		summary: sheet.summary,
		...(sheet.description && { description: sheet.description }),
		operationId: sheet.operationId,
		security,
		...(sheet.parameters && { parameters: sheet.parameters }),
		...(sheet.requestBody && {
			requestBody: {
				required: true,
				content: {
					'application/json': {
						schema: schemaOf(sheet.requestBody.schema),
						...(sheet.requestBody.example !== undefined && { example: sheet.requestBody.example })
					}
				}
			}
		}),
		responses: Object.fromEntries(
			Object.entries(sheet.responses).map(([status, response]) => [status, responseOf(response)])
		)
	};
}

/** The `paths` of the document, one entry per address, one operation per verb. */
export function pathsOf(sheets: RouteSheet[]): Record<string, Record<string, JsonObject>> {
	const paths: Record<string, Record<string, JsonObject>> = {};
	for (const sheet of sheets) {
		(paths[sheet.path] ??= {})[sheet.method] = operationOf(sheet);
	}
	return paths;
}
