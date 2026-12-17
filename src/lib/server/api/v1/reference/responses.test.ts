import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { buildOpenApiDocument } from '../openapi';
import { captureReferenceResponses, steady, type CapturedResponse } from './captureResponses';
import { checkAgainstSheet } from './checkAgainstSheet';
import {
	addOrderLabelSheet,
	addOrderNoteSheet,
	getCatalogProductPictureSheet,
	getCatalogProductSheet,
	getPosCatalogSheet,
	healthSheet,
	listCatalogProductsSheet,
	listOrdersSheet,
	listPaidOrdersSheet,
	listPaidPosOrdersSheet,
	postOrdersSheet,
	pushPosSalesSheet,
	streamOrdersSheet,
	streamOrderUpdatesSheet,
	streamPaidOrdersSheet,
	streamPaidPosOrdersSheet
} from '../sheets/all';
import type { RouteSheet } from '../sheets/routeSheet';

// The object storage is not part of what is compared: the route redirects to wherever it is.
vi.mock('$lib/server/serve-picture', () => ({
	respondWithFormat: (format: { key: string }) =>
		new Response(null, {
			status: 302,
			headers: { location: `https://storage.example/${format.key}` }
		})
}));
// Pictures are only listed when the shop has object storage: the links are built, nothing is read.
vi.mock('$lib/server/s3', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/server/s3')>()),
	s3IsConfigured: () => true
}));

const RESPONSES_REFERENCE = new URL('./responses.reference.json', import.meta.url);
const DOCUMENT_PLACEHOLDER = '<the API document>';

/** The document is compared on its own, fact by fact; here it only has to be the one the route serves. */
function withoutDocument(captured: Record<string, CapturedResponse>) {
	const served = captured['openapi.json'].body;
	return {
		served,
		rest: {
			...captured,
			'openapi.json': { ...captured['openapi.json'], body: DOCUMENT_PLACEHOLDER }
		}
	};
}

describe('the real responses of the API', () => {
	it('are the ones the reference copy holds, operation by operation', async () => {
		const { served, rest } = withoutDocument(await captureReferenceResponses());
		const current = steady(rest);
		if (process.env.UPDATE_API_REFERENCE === '1') {
			writeFileSync(RESPONSES_REFERENCE, JSON.stringify(current, null, '\t') + '\n');
		}
		const reference = JSON.parse(readFileSync(RESPONSES_REFERENCE, 'utf-8'));

		expect(current).toEqual(reference);
		expect(served).toEqual(
			JSON.parse(JSON.stringify(buildOpenApiDocument({ serverUrl: 'http://localhost' })))
		);
	}, 60_000);

	it('do not vary from one run to the next', async () => {
		const first = steady(withoutDocument(await captureReferenceResponses()).rest);
		const second = steady(withoutDocument(await captureReferenceResponses()).rest);

		expect(second).toEqual(first);
	}, 120_000);

	it('match what the sheet of their operation says, with no field the sheet does not describe', async () => {
		/** The operation each captured answer came from, and the status the sheet describes it under. */
		const SHEET_OF: Record<string, [RouteSheet, number]> = {
			health: [healthSheet, 200],
			'catalog/products': [listCatalogProductsSheet, 200],
			'catalog/products?picture=url&sizes=all': [listCatalogProductsSheet, 200],
			'catalog/products/{id}': [getCatalogProductSheet, 200],
			'catalog/products/{id}/picture': [getCatalogProductPictureSheet, 200],
			'orders (list)': [listOrdersSheet, 200],
			'orders (list, filtered)': [listOrdersSheet, 200],
			'orders/paid': [listPaidOrdersSheet, 200],
			'orders/stream': [streamOrdersSheet, 200],
			'orders/paid/stream': [streamPaidOrdersSheet, 200],
			'orders/updates/stream': [streamOrderUpdatesSheet, 200],
			'pos/products': [getPosCatalogSheet, 200],
			'pos/orders (poll)': [listPaidPosOrdersSheet, 200],
			'pos/orders/stream': [streamPaidPosOrdersSheet, 200],
			'400 on a malformed parameter: catalog list': [listCatalogProductsSheet, 400],
			'400 on a malformed parameter: catalog product': [getCatalogProductSheet, 400],
			'400 on a malformed parameter: catalog picture': [getCatalogProductPictureSheet, 400],
			'400 on a malformed parameter: paid orders': [listPaidOrdersSheet, 400],
			'400 on a malformed parameter: PoS catalog': [getPosCatalogSheet, 400],
			'401 without a key': [listOrdersSheet, 401],
			'403 without the right': [postOrdersSheet, 403],
			'400 on a malformed batch': [postOrdersSheet, 400],
			'orders (write)': [postOrdersSheet, 200],
			'orders/{orderId}/labels': [addOrderLabelSheet, 200],
			'orders/{orderId}/notes': [addOrderNoteSheet, 200],
			'pos/orders (write)': [pushPosSalesSheet, 200]
		};
		const captured = await captureReferenceResponses();

		const problems: string[] = [];
		const unchecked: string[] = [];
		for (const [name, [sheet, status]] of Object.entries(SHEET_OF)) {
			expect(captured[name].status, name).toBe(status);
			const result = checkAgainstSheet(sheet, status, captured[name]);
			if (!result.checked) {
				unchecked.push(name);
			}
			problems.push(...result.problems.map((problem) => `${name} — ${problem}`));
		}

		expect(problems).toEqual([]);
		expect(unchecked).toEqual([]);
		// The operations that answer with no JSON body are the three that are not data.
		expect(
			Object.keys(captured)
				.filter((name) => !(name in SHEET_OF))
				.sort()
		).toEqual(['catalog/products/{id}/picture/{width}', 'docs', 'openapi.json']);
	}, 60_000);
});
