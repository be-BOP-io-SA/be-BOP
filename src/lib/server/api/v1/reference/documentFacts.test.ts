import { describe, expect, it } from 'vitest';
import { documentFacts } from './documentFacts';

describe('the facts of a document', () => {
	it('say where a field is, whether a schema was defined once or written in place', () => {
		const shared = {
			components: { schemas: { Id: { type: 'string' } } },
			paths: { '/a': { get: { schema: { $ref: '#/components/schemas/Id' } } } }
		};
		const inline = { paths: { '/a': { get: { schema: { type: 'string' } } } } };

		expect(documentFacts(shared)).toEqual(documentFacts(inline));
	});

	it('take an allOf of one schema for that schema', () => {
		const wrapped = {
			paths: { '/a': { schema: { allOf: [{ type: 'object' }], description: 'd' } } }
		};
		const direct = { paths: { '/a': { schema: { type: 'object', description: 'd' } } } };

		expect(documentFacts(wrapped)).toEqual(documentFacts(direct));
	});

	it('keep an allOf of several schemas as it is', () => {
		const document = {
			paths: { '/a': { schema: { allOf: [{ type: 'object' }, { type: 'string' }] } } }
		};

		expect(documentFacts(document)).toEqual([
			'paths./a.schema.allOf[0].type = "object"',
			'paths./a.schema.allOf[1].type = "string"'
		]);
	});

	it('tell parameters apart by where they are and what they are called, not by their rank', () => {
		const query = { name: 'limit', in: 'query' };
		const header = { name: 'limit', in: 'header' };

		expect(documentFacts({ parameters: [query, header] })).toEqual(
			documentFacts({ parameters: [header, query] })
		);
		expect(documentFacts({ parameters: [query] })).not.toEqual(
			documentFacts({ parameters: [header] })
		);
	});

	it('do not tell the order of what is only a set', () => {
		expect(documentFacts({ enum: ['b', 'a'], required: ['y', 'x'] })).toEqual(
			documentFacts({ enum: ['a', 'b'], required: ['x', 'y'] })
		);
	});
});
