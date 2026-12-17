import { describe, expect, it } from 'vitest';
import { zodOf } from '../reference/checkAgainstSheet';
import { strictly } from '../reference/strictSchema';
import { routeSheets } from '.';
import type { SchemaSpec } from './routeSheet';

/** The zod schema of a spec, which every body that has an example is described by. */
function schemaOf(spec: SchemaSpec | undefined) {
	const schema = zodOf(spec);
	if (!schema) {
		throw new Error('this body is not described by a zod schema');
	}
	return schema;
}

describe('the examples the sheets give', () => {
	const withRequestExample = routeSheets.filter(
		(sheet) => sheet.requestBody?.example !== undefined
	);

	it('include a request for each operation that takes a body, but the point-of-sale push', () => {
		const withoutExample = routeSheets
			.filter((sheet) => sheet.requestBody && sheet.requestBody.example === undefined)
			.map((sheet) => sheet.operationId);

		expect(withoutExample).toEqual(['pushPosSales']);
	});

	it.each(withRequestExample.map((sheet) => [sheet.operationId, sheet] as const))(
		'give %s a request the schema that validates it accepts, and that refuses another field',
		(_operation, sheet) => {
			const schema = schemaOf(sheet.requestBody?.schema);
			const example = sheet.requestBody?.example;

			expect(schema.safeParse(example).success).toBe(true);
			expect(strictly(schema).safeParse({ ...(example as object), unknownField: 1 }).success).toBe(
				false
			);
		}
	);

	it('give an answer the schema of that answer accepts', () => {
		const withAnswerExample = routeSheets.flatMap((sheet) =>
			Object.entries(sheet.responses)
				.filter(([, response]) => response.example !== undefined && response.schema)
				.map(([status, response]) => ({ sheet, status, response }))
		);
		const jsonOnes = withAnswerExample.filter(
			({ response }) => (response.contentType ?? 'application/json') === 'application/json'
		);

		expect(jsonOnes.map(({ sheet }) => sheet.operationId)).toEqual(['addOrderLabel']);
		for (const { response } of jsonOnes) {
			expect(strictly(schemaOf(response.schema)).safeParse(response.example).success).toBe(true);
		}
	});
});
