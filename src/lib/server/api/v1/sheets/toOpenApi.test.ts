import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { RouteSheet } from './routeSheet';
import { definedSchemas, operationOf, pathsOf, schemaOf, zodToOpenApi } from './toOpenApi';

describe('a zod schema as the API document writes it', () => {
	it('gives the first value an integer above zero may take', () => {
		expect(zodToOpenApi(z.number().int().positive().max(9))).toEqual({
			type: 'integer',
			minimum: 1,
			maximum: 9
		});
	});

	it('says an unknown value is `true`, not an empty schema', () => {
		expect(zodToOpenApi(z.record(z.unknown()))).toEqual({
			type: 'object',
			additionalProperties: true
		});
	});

	it('forbids other fields on a strict object only', () => {
		expect(zodToOpenApi(z.object({ a: z.string() }).strict())).toMatchObject({
			additionalProperties: false
		});
		expect(zodToOpenApi(z.object({ a: z.string() }))).not.toHaveProperty('additionalProperties');
	});

	it('keeps the descriptions given to fields, and what is optional', () => {
		const schema = z.object({ a: z.string().describe('The a.'), b: z.number().optional() });

		expect(zodToOpenApi(schema)).toEqual({
			type: 'object',
			required: ['a'],
			properties: { a: { type: 'string', description: 'The a.' }, b: { type: 'number' } }
		});
	});

	it('says nothing of a rule that crosses fields, which zod keeps for itself', () => {
		const schema = z
			.object({ from: z.number(), to: z.number() })
			.refine((range) => range.from <= range.to, 'from must not exceed to');

		expect(JSON.stringify(zodToOpenApi(schema))).not.toContain('exceed');
	});

	it('merges by hand what zod cannot say over what it generates', () => {
		const schema = schemaOf({
			zod: z.object({ ok: z.boolean() }),
			patch: { properties: { ok: { example: true } } }
		});

		expect(schema).toMatchObject({ properties: { ok: { type: 'boolean', example: true } } });
	});

	it('points at a schema the document defines once', () => {
		expect(schemaOf({ ref: 'ErrorEnvelope' })).toEqual({
			$ref: '#/components/schemas/ErrorEnvelope'
		});
	});
});

const sheet: RouteSheet = {
	path: '/api/v1/things/{id}',
	method: 'get',
	operationId: 'getThing',
	tags: ['things'],
	summary: 'One thing',
	scope: 'catalog:read',
	responses: { '200': { description: 'The thing', schema: z.object({ id: z.string() }) } }
};

describe('an operation of the document, from its sheet', () => {
	it('asks for the right the sheet names, by Bearer and by X-Api-Key', () => {
		expect(operationOf(sheet).security).toEqual([
			{ BearerAuth: ['catalog:read'] },
			{ ApiKeyAuth: ['catalog:read'] }
		]);
	});

	it('asks for no key when the sheet names no right', () => {
		expect(operationOf({ ...sheet, scope: undefined }).security).toEqual([]);
	});

	it('describes each answer by its status, with its body when there is one', () => {
		const operation = operationOf({
			...sheet,
			responses: { ...sheet.responses, '204': { description: 'Nothing to say' } }
		});

		expect(operation.responses).toEqual({
			'200': {
				description: 'The thing',
				content: {
					'application/json': {
						schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }
					}
				}
			},
			'204': { description: 'Nothing to say' }
		});
	});

	it('puts the operations of one address under it, by verb', () => {
		const paths = pathsOf([sheet, { ...sheet, method: 'post', operationId: 'postThing' }]);

		expect(Object.keys(paths)).toEqual(['/api/v1/things/{id}']);
		expect(Object.keys(paths['/api/v1/things/{id}'])).toEqual(['get', 'post']);
	});
});

describe('a schema the document defines once', () => {
	const price = z.object({ amount: z.number() }).describe('A price.');
	const named = definedSchemas({ Price: price });

	it('is written in full where it is defined', () => {
		expect(named.Price).toEqual({
			type: 'object',
			required: ['amount'],
			properties: { amount: { type: 'number' } },
			description: 'A price.'
		});
	});

	it('is pointed at from inside another schema, without its own description', () => {
		const order = z.object({ total: price, tip: price.optional() });

		expect(zodToOpenApi(order)).toEqual({
			type: 'object',
			required: ['total'],
			properties: {
				total: { $ref: '#/components/schemas/Price' },
				tip: { $ref: '#/components/schemas/Price' }
			}
		});
	});

	it('is pointed at with the description a field gave it, which is about the field', () => {
		const order = z.object({ tip: price.optional().describe('What was left on top.') });

		expect(zodToOpenApi(order)).toMatchObject({
			properties: {
				tip: { $ref: '#/components/schemas/Price', description: 'What was left on top.' }
			}
		});
	});
});
