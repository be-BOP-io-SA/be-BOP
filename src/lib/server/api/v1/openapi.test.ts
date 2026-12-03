import { describe, expect, it } from 'vitest';
import { buildOpenApiDocument } from './openapi';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** The document as the JSON a client receives, which is what these tests are about. */
const documentOf = (opts?: Parameters<typeof buildOpenApiDocument>[0]): Json =>
	JSON.parse(JSON.stringify(buildOpenApiDocument(opts)));

function has(node: Json, ...keys: string[]): boolean {
	let current: Json | undefined = node;
	for (const key of keys) {
		if (typeof current !== 'object' || current === null || !(key in current)) {
			return false;
		}
		current = (current as { [key: string]: Json })[key];
	}
	return true;
}

/** What the document holds at that place, and a clear failure when there is nothing there. */
function at(node: Json, ...keys: string[]): Json {
	let current: Json = node;
	for (const [index, key] of keys.entries()) {
		if (!has(current, key)) {
			throw new Error(`the document has nothing at ${keys.slice(0, index + 1).join(' → ')}`);
		}
		current = (current as { [key: string]: Json })[key];
	}
	return current;
}

const parameterNames = (operation: Json) =>
	(at(operation, 'parameters') as Array<{ name: string }>).map((parameter) => parameter.name);

const rights = (scope: string) => [{ BearerAuth: [scope] }, { ApiKeyAuth: [scope] }];

describe('the API document', () => {
	it('is an OpenAPI 3 document with its core paths', () => {
		const doc = documentOf({ serverUrl: 'https://shop.example' });
		expect(at(doc, 'openapi')).toMatch(/^3\./);
		expect(at(doc, 'info', 'version')).toBe('v1');
		for (const path of [
			'/api/v1/health',
			'/api/v1/orders',
			'/api/v1/catalog/products',
			'/api/v1/orders/paid',
			'/api/v1/orders/paid/stream',
			'/api/v1/orders/stream',
			'/api/v1/orders/updates/stream',
			'/api/v1/openapi.json',
			'/api/v1/docs'
		]) {
			expect(has(doc, 'paths', path), path).toBe(true);
		}
		expect(has(doc, 'components', 'securitySchemes', 'BearerAuth')).toBe(true);
		expect(has(doc, 'components', 'securitySchemes', 'ApiKeyAuth')).toBe(true);
		expect(at(doc, 'servers', '0', 'url')).toBe('https://shop.example');
	});

	it('documents the orders write rights and its reusable schemas', () => {
		const doc = documentOf();
		const post = at(doc, 'paths', '/api/v1/orders', 'post');
		expect(at(post, 'security')).toEqual(rights('orders:write'));
		expect(at(post, 'requestBody', 'content', 'application/json', 'schema')).toEqual({
			$ref: '#/components/schemas/OrderWriteRequest'
		});
		expect(has(doc, 'components', 'schemas', 'OrderWriteRequest')).toBe(true);
		expect(has(doc, 'components', 'schemas', 'OrderWriteCommand')).toBe(true);
		const statusEnum = at(
			doc,
			'components',
			'schemas',
			'OrdersWriteResponse',
			'properties',
			'status',
			'enum'
		);
		expect(statusEnum).toContain('ok_with_warnings');
		expect(statusEnum).toContain('ok_with_errors');
	});

	it('documents catalog:read, orders:read, and the paid-orders poll', () => {
		const doc = documentOf();
		expect(at(doc, 'tags')).toContainEqual(expect.objectContaining({ name: 'catalog' }));
		for (const path of [
			'/api/v1/catalog/products',
			'/api/v1/catalog/products/{id}',
			'/api/v1/orders/paid'
		]) {
			expect(has(doc, 'paths', path), path).toBe(true);
		}
		expect(at(doc, 'info', 'description')).toMatch(/catalog:read/);
		expect(at(doc, 'info', 'description')).toMatch(/orders:read/);
		const bearer = at(doc, 'components', 'securitySchemes', 'BearerAuth', 'description');
		expect(bearer).toMatch(/orders:write/);
		expect(bearer).toMatch(/catalog:read/);
		expect(at(doc, 'paths', '/api/v1/catalog/products', 'get', 'security')).toEqual(
			rights('catalog:read')
		);
		expect(at(doc, 'paths', '/api/v1/orders/paid', 'get', 'security')).toEqual(
			rights('orders:read')
		);
		expect(at(doc, 'paths', '/api/v1/orders', 'get', 'security')).toEqual(rights('orders:read'));
	});

	it('documents pictures as be-BOP links in every generated size, never object storage', () => {
		const doc = documentOf();
		const schemas = at(doc, 'components', 'schemas');
		expect(at(schemas, 'CatalogProduct', 'properties', 'picture')).toEqual({
			$ref: '#/components/schemas/CatalogPicture'
		});
		const picture = at(schemas, 'CatalogPicture');
		expect(at(schemas, 'PosImageData', 'properties')).toEqual(at(picture, 'properties'));
		expect(at(picture, 'required')).toEqual(['url', 'width', 'height', 'formats']);
		expect(at(picture, 'description')).toMatch(/never at object storage/i);
		// The bytes come from the API's own route, not the storefront one headless mode gates.
		const bytesPath = /\/api\/v1\/catalog\/products\/.+\/picture\/\d+$/;
		expect(at(picture, 'properties', 'url', 'example')).toMatch(bytesPath);
		expect(at(picture, 'properties', 'formats', 'items', 'properties', 'url', 'example')).toMatch(
			bytesPath
		);
		expect(has(doc, 'paths', '/api/v1/catalog/products/{id}/picture/{width}')).toBe(true);
	});

	it('documents the per-product picture endpoint as JSON, like the rest of the surface', () => {
		const get = at(documentOf(), 'paths', '/api/v1/catalog/products/{id}/picture', 'get');
		expect(at(get, 'security')).toEqual(rights('catalog:read'));
		const ok = at(get, 'responses', '200');
		expect(Object.keys(at(ok, 'content') as object)).toEqual(['application/json']);
		expect(at(ok, 'content', 'application/json', 'schema', 'properties', 'picture')).toEqual({
			$ref: '#/components/schemas/CatalogPicture'
		});
		expect(has(get, 'responses', '304')).toBe(true);
	});

	it('documents the paid-order SSE stream: event-stream body, Last-Event-ID, no start date', () => {
		const get = at(documentOf(), 'paths', '/api/v1/orders/paid/stream', 'get');
		// Streaming is its own right: holding a connection open is not the same as reading a page.
		expect(at(get, 'security')).toEqual(rights('orders:stream'));
		expect(has(get, 'responses', '200', 'content', 'text/event-stream')).toBe(true);
		const names = parameterNames(get);
		expect(names).not.toContain('since_ts');
		expect(names).toContain('Last-Event-ID');
		expect(at(get, 'description')).toMatch(/heartbeat/);
	});

	it('documents the PoS seam as its own surface, in the seam wire shapes', () => {
		const doc = documentOf();
		expect(at(doc, 'tags')).toContainEqual(expect.objectContaining({ name: 'pos' }));

		const catalog = at(doc, 'paths', '/api/v1/pos/products', 'get');
		// Its own right: a till credential must not double as a general catalog reader.
		expect(at(catalog, 'security')).toEqual(rights('pos:read'));
		// Whole catalog, no page cursor.
		expect(parameterNames(catalog)).toEqual(['picture', 'sizes', 'If-None-Match']);
		expect(has(catalog, 'responses', '304')).toBe(true);

		// tagIds alone is a list of slugs; the dictionary resolves them.
		const catalogSchema = at(catalog, 'responses', '200', 'content', 'application/json', 'schema');
		expect(at(catalogSchema, 'required')).toEqual(['products', 'tags']);
		expect(at(catalogSchema, 'properties', 'tags', 'items')).toEqual({
			$ref: '#/components/schemas/PosCatalogTag'
		});

		const stream = at(doc, 'paths', '/api/v1/pos/orders/stream', 'get');
		expect(has(stream, 'responses', '200', 'content', 'text/event-stream')).toBe(true);
		expect(at(stream, 'description')).toMatch(/advisory/);
		expect(at(stream, 'description')).toMatch(/at-least-once/);
		expect(at(stream, 'security')).toEqual(rights('pos:stream'));

		// The poll is the primary transport and shares the stream's resume vocabulary.
		const poll = at(doc, 'paths', '/api/v1/pos/orders', 'get');
		expect(at(poll, 'security')).toEqual(rights('pos:read'));
		expect(parameterNames(poll)).toEqual([
			'since_ts',
			'last_event_id',
			'tag',
			'limit',
			'If-None-Match'
		]);

		const push = at(doc, 'paths', '/api/v1/pos/orders', 'post');
		expect(at(push, 'security')).toEqual(rights('pos:write'));
		expect(at(push, 'requestBody', 'content', 'application/json', 'schema', 'type')).toBe('array');
	});

	it('keeps the PoS wire shapes distinct from the general API ones', () => {
		const schemas = at(documentOf(), 'components', 'schemas');
		// Minor units on the seam, as everywhere else.
		expect(at(schemas, 'PosPrice', 'properties', 'amountMinor', 'type')).toBe('integer');
		expect(at(schemas, 'PosPrice', 'required')).toEqual(['amountMinor', 'currency']);
		expect(at(schemas, 'AmountMinor', 'type')).toBe('integer');
		// Slug, which PosSaleItem.product refers back to.
		expect(at(schemas, 'PosCatalogProduct', 'required')).toContain('slug');
		// Catalog prices exclude VAT on both surfaces, so both publish the resolved rate.
		expect(at(schemas, 'PosCatalogProduct', 'required')).toContain('vatRate');
		expect(at(schemas, 'CatalogProduct', 'properties', 'vatRate', 'type')).toBe('number');
		// returnable is never emitted: returnables are flagged by tag.
		expect(Object.keys(at(schemas, 'PosCatalogProduct', 'properties') as object)).not.toContain(
			'returnable'
		);
		// No order is flagged as belonging to a particular integration; what it does carry is what
		// a register needs to reconcile — the amount received and the VAT inside it.
		expect(Object.keys(at(schemas, 'PosPaidOrderEvent', 'properties') as object)).toEqual([
			'orderId',
			'externalOrderId',
			'customFields',
			'amount',
			'chosenVariations',
			'vat'
		]);
		expect(at(schemas, 'PosPaidOrderEvent', 'required')).toEqual(['orderId', 'amount']);
		// The seam reuses the shared picture schema.
		expect(at(schemas, 'PosImageData', 'properties')).toEqual(
			at(schemas, 'CatalogPicture', 'properties')
		);
	});

	it('documents the picture encoding and size parameters on every catalog read', () => {
		const doc = documentOf();
		for (const path of [
			'/api/v1/catalog/products',
			'/api/v1/catalog/products/{id}',
			'/api/v1/catalog/products/{id}/picture',
			'/api/v1/pos/products'
		]) {
			const parameters = at(doc, 'paths', path, 'get', 'parameters') as Array<{
				name: string;
				schema?: { enum?: string[]; pattern?: string };
			}>;
			expect(parameters.find((p) => p.name === 'picture')?.schema?.enum, path).toEqual([
				'url',
				'data-uri',
				'none'
			]);
			expect(parameters.find((p) => p.name === 'sizes')?.schema?.pattern, path).toBe(
				'^(all|[1-9][0-9]*)$'
			);
		}
	});

	it('documents conditional GETs (ETag / If-None-Match / 304) on reads only', () => {
		const doc = documentOf();
		for (const path of [
			'/api/v1/catalog/products',
			'/api/v1/catalog/products/{id}',
			'/api/v1/orders/paid'
		]) {
			const get = at(doc, 'paths', path, 'get');
			expect(parameterNames(get), path).toContain('If-None-Match');
			expect(has(get, 'responses', '200', 'headers', 'ETag'), path).toBe(true);
			expect(has(get, 'responses', '304'), path).toBe(true);
			expect(has(get, 'responses', '304', 'headers', 'ETag'), path).toBe(true);
			expect(has(get, 'responses', '304', 'content'), path).toBe(false);
		}
		// Writes stay on idempotency keys: no validator, no precondition.
		const post = at(doc, 'paths', '/api/v1/orders', 'post');
		expect(has(post, 'responses', '304')).toBe(false);
		expect(has(post, 'responses', '200', 'headers')).toBe(false);
	});

	it('strongly recommends externalPaymentId on OrderPayment and shows it in example', () => {
		const doc = documentOf();
		expect(
			at(
				doc,
				'components',
				'schemas',
				'OrderPayment',
				'properties',
				'externalPaymentId',
				'description'
			)
		).toMatch(/strongly recommended/i);
		const example = at(
			doc,
			'paths',
			'/api/v1/orders',
			'post',
			'requestBody',
			'content',
			'application/json',
			'example'
		) as { orders: Array<{ payments: Array<{ externalPaymentId?: string }> }> };
		expect(example.orders[0].payments[0].externalPaymentId).toBeTruthy();
		expect(
			at(doc, 'components', 'schemas', 'ApiV1Warning', 'properties', 'code', 'enum')
		).toContain('PAYMENT_SYNC_FAILED');
	});
});
