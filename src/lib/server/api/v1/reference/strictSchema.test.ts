import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { strictly } from './strictSchema';

describe('a schema read strictly', () => {
	it('refuses a field it does not know, where a plain schema lets it through', () => {
		const schema = z.object({ a: z.string() });

		expect(schema.safeParse({ a: 'x', b: 1 }).success).toBe(true);
		expect(strictly(schema).safeParse({ a: 'x', b: 1 }).success).toBe(false);
	});

	it('refuses it at every depth: in a list, an optional, a nullable, a record and a union', () => {
		const inner = z.object({ a: z.string() });
		const schema = z.object({
			list: z.array(inner),
			maybe: inner.optional(),
			nullable: inner.nullable(),
			byName: z.record(z.string(), inner),
			either: z.union([inner, z.string()])
		});
		const valid = {
			list: [{ a: 'x' }],
			maybe: { a: 'x' },
			nullable: { a: 'x' },
			byName: { k: { a: 'x' } },
			either: { a: 'x' }
		};

		expect(strictly(schema).safeParse(valid).success).toBe(true);
		for (const place of ['list', 'maybe', 'nullable', 'byName', 'either']) {
			const withExtra = structuredClone(valid) as Record<string, unknown>;
			const target = withExtra[place];
			const holder = Array.isArray(target)
				? target[0]
				: place === 'byName'
				? (target as Record<string, object>).k
				: target;
			(holder as Record<string, unknown>).extra = 1;
			expect(strictly(schema).safeParse(withExtra).success, place).toBe(false);
		}
	});

	it('keeps what the schema checks otherwise, and what it does not describe', () => {
		const schema = z.object({ n: z.number().int(), any: z.custom<{ free: true }>() });

		expect(strictly(schema).safeParse({ n: 1.5, any: {} }).success).toBe(false);
		expect(strictly(schema).safeParse({ n: 1, any: { whatever: 1 } }).success).toBe(true);
	});

	it('sees through a rule the schema adds on top of its fields', () => {
		const schema = z.object({ a: z.string() }).refine((value) => value.a !== 'no', 'not no');

		expect(strictly(schema).safeParse({ a: 'x', b: 1 }).success).toBe(false);
		expect(strictly(schema).safeParse({ a: 'x' }).success).toBe(true);
	});
});
