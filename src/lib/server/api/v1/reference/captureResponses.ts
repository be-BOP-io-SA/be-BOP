import { ObjectId } from 'mongodb';
import { collections } from '$lib/server/database';
import { runtimeConfig } from '$lib/server/runtime-config';
import { cleanDb, insertTestOrder } from '$lib/server/test-utils';
import { TEST_DIGITAL_PRODUCT } from '$lib/server/seed/product';
import { createApiKey } from '$lib/server/api/keys';
import { API_V1_SCOPES } from '$lib/types/ApiV1';
import { closeAllStreams } from '../orders/paidStreamConnection';
import { resetPaidOrderStreamHub } from '../orders/paidStreamHub';
import { encodeStreamCursor, openingCursor } from '../orders/paidStream';
import { posCursorScope } from '../pos/paidEvents';

type Handler = (event: unknown) => Response | Promise<Response>;
type RouteModule = Partial<Record<'GET' | 'POST', Handler>>;

/** The route files, loaded as the application loads them. */
const routes = import.meta.glob<RouteModule>('/src/routes/api/v1/**/+server.ts', { eager: true });

const ORIGIN = 'http://localhost';
const PAST = new Date('2020-01-01T09:00:00.000Z');

type Call = {
	/** Where the route lives under `src/routes/api/v1`, as the directory is spelled. */
	route: string;
	verb: 'GET' | 'POST';
	/** The address asked for, under /api/v1. */
	path: string;
	params?: Record<string, string>;
	body?: unknown;
	/** Name of the key to send: absent means no key at all. */
	key?: string;
	headers?: Record<string, string>;
	/** A stream is read until it has sent this many events. */
	events?: number;
};

export type CapturedResponse = {
	status: number;
	headers: Record<string, string>;
	body: unknown;
};

const KEPT_HEADERS = ['content-type', 'cache-control', 'etag', 'retry-after', 'location'];

async function callRoute(call: Call, secrets: Record<string, string>): Promise<Response> {
	const module = routes[`/src/routes/api/v1/${call.route}/+server.ts`];
	const handler = module?.[call.verb];
	if (!handler) {
		throw new Error(`no ${call.verb} handler in ${call.route}`);
	}
	const headers = new Headers(call.headers);
	if (call.key) {
		headers.set('authorization', `Bearer ${secrets[call.key]}`);
	}
	if (call.body !== undefined) {
		headers.set('content-type', 'application/json');
	}
	const url = `${ORIGIN}/api/v1${call.path}`;
	return handler({
		request: new Request(url, {
			method: call.verb,
			headers,
			...(call.body !== undefined && { body: JSON.stringify(call.body) })
		}),
		url: new URL(url),
		params: call.params ?? {},
		locals: { clientIp: '203.0.113.9' }
	});
}

/** What a stream sends until it has sent `events` events, then it is closed. */
async function readStream(response: Response, events: number): Promise<string> {
	const reader = response.body?.getReader();
	const decoder = new TextDecoder();
	let text = '';
	const deadline = Date.now() + 5_000;
	while (reader && Date.now() < deadline) {
		// A stream with nothing more to say does not end: it waits, so the wait is bounded.
		const next = await Promise.race([
			reader.read(),
			new Promise<null>((resolve) => setTimeout(() => resolve(null), deadline - Date.now()))
		]);
		if (!next || next.done) {
			break;
		}
		text += decoder.decode(next.value);
		if ((text.match(/^data: /gm) ?? []).length >= events) {
			break;
		}
	}
	// Not awaited: the stream is closed with the others once the call is done.
	void reader?.cancel().catch(() => undefined);
	return text;
}

async function capture(call: Call, secrets: Record<string, string>): Promise<CapturedResponse> {
	const response = await callRoute(call, secrets);
	const headers = Object.fromEntries(
		KEPT_HEADERS.flatMap((name) => {
			const value = response.headers.get(name);
			return value === null ? [] : [[name, value]];
		})
	);
	if (call.events !== undefined) {
		return { status: response.status, headers, body: await readStream(response, call.events) };
	}
	const text = await response.text();
	const isJson = (response.headers.get('content-type') ?? '').includes('json');
	return { status: response.status, headers, body: isJson && text ? JSON.parse(text) : text };
}

async function seed(): Promise<Record<string, string>> {
	await cleanDb();
	runtimeConfig.apiV1 = { ...runtimeConfig.apiV1, enabled: true, corsOrigins: [] };
	runtimeConfig.mainCurrency = 'EUR';
	runtimeConfig.secondaryCurrency = 'USD';
	runtimeConfig.vatExempted = true;

	await collections.tags.insertOne({
		_id: 'ref-tag',
		name: 'Drinks',
		family: 'kind',
		createdAt: PAST,
		updatedAt: PAST
	} as never);
	await collections.products.insertOne({
		...TEST_DIGITAL_PRODUCT,
		_id: 'ref-product',
		alias: ['ref-product'],
		tagIds: ['ref-tag']
	});
	await collections.pictures.insertOne({
		_id: 'ref-picture',
		productId: 'ref-product',
		name: 'ref',
		createdAt: PAST,
		updatedAt: PAST,
		storage: {
			original: { key: 'products/ref/original.png', width: 1024, height: 1024, size: 900 },
			formats: [
				{ key: 'products/ref/128.webp', width: 128, height: 128, size: 100 },
				{ key: 'products/ref/512.webp', width: 512, height: 512, size: 400 }
			]
		}
	});
	await collections.labels.insertOne({
		_id: 'ref-label',
		name: 'Reference',
		color: '#F7931A',
		icon: 'star',
		createdAt: PAST,
		updatedAt: PAST
	});
	await collections.posPaymentSubtypes.insertOne({
		_id: new ObjectId(),
		slug: 'cashless',
		name: 'Cashless',
		sortOrder: 0,
		createdAt: PAST,
		updatedAt: PAST
	});

	const at = (minutes: number) => new Date(PAST.getTime() + minutes * 60_000);
	await insertTestOrder({ _id: 'ref-order-1', number: 9001, createdAt: at(1), updatedAt: at(1) });
	await insertTestOrder({
		_id: 'ref-order-2',
		number: 9002,
		createdAt: at(2),
		updatedAt: at(2),
		orderLabelIds: ['ref-label'],
		annotatedAt: at(3),
		notes: [
			{
				content: 'Handed over',
				createdAt: at(3),
				role: 'system',
				userId: 'ref'
			}
		] as never
	});
	await insertTestOrder({
		_id: 'ref-order-3',
		number: 9003,
		status: 'pending',
		createdAt: at(4),
		updatedAt: at(4),
		payments: [{ status: 'pending' }]
	});

	const secrets: Record<string, string> = {};
	for (const name of ['all', 'orders-read-only']) {
		const scopes = name === 'all' ? [...API_V1_SCOPES] : (['orders:read'] as const);
		const { secret } = await createApiKey({ name: `ref-${name}`, scopes: [...scopes] });
		secrets[name] = secret;
	}
	return secrets;
}

/** Every stream starts from before the fixtures, so what it sends is replayed, not waited for. */
async function cursors(): Promise<Record<string, string>> {
	const key = await collections.apiKeys.findOne({ name: 'ref-all' });
	const keyId = String(key?._id);
	const start = openingCursor(PAST.getTime() - 1);
	return {
		all: encodeStreamCursor(start, { keyId, feed: 'all' }),
		paid: encodeStreamCursor(start, { keyId, feed: 'paid' }),
		annotations: encodeStreamCursor(start, { keyId, feed: 'annotations' }),
		pos: encodeStreamCursor(start, posCursorScope(keyId))
	};
}

const sale = {
	externalOrderId: 'ref-sale-1',
	soldAt: '2020-01-02T10:00:00.000Z',
	method: 'cashless',
	totalPrice: { amountMinor: 10000, currency: 'EUR' },
	items: [{ product: 'ref-product', quantity: 1, price: { amountMinor: 10000, currency: 'EUR' } }]
};

/**
 * One real call to each of the 19 operations, plus the refusals that show the shared envelope,
 * against a seeded database. The writes come last: they change what the reads would have said.
 */
export async function captureReferenceResponses(): Promise<Record<string, CapturedResponse>> {
	const secrets = await seed();
	const resume = await cursors();
	const calls: Array<[string, Call]> = [
		['health', { route: 'health', verb: 'GET', path: '/health' }],
		['openapi.json', { route: 'openapi.json', verb: 'GET', path: '/openapi.json' }],
		['docs', { route: 'docs', verb: 'GET', path: '/docs' }],
		[
			'catalog/products',
			{ route: 'catalog/products', verb: 'GET', path: '/catalog/products', key: 'all' }
		],
		[
			'catalog/products?picture=url&sizes=all',
			{
				route: 'catalog/products',
				verb: 'GET',
				path: '/catalog/products?picture=url&sizes=all',
				key: 'all'
			}
		],
		[
			'catalog/products/{id}',
			{
				route: 'catalog/products/[id]',
				verb: 'GET',
				path: '/catalog/products/ref-product',
				params: { id: 'ref-product' },
				key: 'all'
			}
		],
		[
			'catalog/products/{id}/picture',
			{
				route: 'catalog/products/[id]/picture',
				verb: 'GET',
				path: '/catalog/products/ref-product/picture',
				params: { id: 'ref-product' },
				key: 'all'
			}
		],
		[
			'catalog/products/{id}/picture/{width}',
			{
				route: 'catalog/products/[id]/picture/[width]',
				verb: 'GET',
				path: '/catalog/products/ref-product/picture/128',
				params: { id: 'ref-product', width: '128' }
			}
		],
		['orders (list)', { route: 'orders', verb: 'GET', path: '/orders', key: 'all' }],
		[
			'orders (list, filtered)',
			{ route: 'orders', verb: 'GET', path: '/orders?status=paid&limit=1', key: 'all' }
		],
		['orders/paid', { route: 'orders/paid', verb: 'GET', path: '/orders/paid', key: 'all' }],
		[
			'orders/stream',
			{
				route: 'orders/stream',
				verb: 'GET',
				path: `/orders/stream?last_event_id=${encodeURIComponent(resume.all)}`,
				key: 'all',
				events: 3
			}
		],
		[
			'orders/paid/stream',
			{
				route: 'orders/paid/stream',
				verb: 'GET',
				path: `/orders/paid/stream?last_event_id=${encodeURIComponent(resume.paid)}`,
				key: 'all',
				events: 2
			}
		],
		[
			'orders/updates/stream',
			{
				route: 'orders/updates/stream',
				verb: 'GET',
				path: `/orders/updates/stream?last_event_id=${encodeURIComponent(resume.annotations)}`,
				key: 'all',
				events: 1
			}
		],
		['pos/products', { route: 'pos/products', verb: 'GET', path: '/pos/products', key: 'all' }],
		['pos/orders (poll)', { route: 'pos/orders', verb: 'GET', path: '/pos/orders', key: 'all' }],
		[
			'pos/orders/stream',
			{
				route: 'pos/orders/stream',
				verb: 'GET',
				path: `/pos/orders/stream?last_event_id=${encodeURIComponent(resume.pos)}`,
				key: 'all',
				events: 2
			}
		],
		[
			'400 on a malformed parameter: catalog list',
			{ route: 'catalog/products', verb: 'GET', path: '/catalog/products?limit=abc', key: 'all' }
		],
		[
			'400 on a malformed parameter: catalog product',
			{
				route: 'catalog/products/[id]',
				verb: 'GET',
				path: '/catalog/products/ref-product?picture=bogus',
				params: { id: 'ref-product' },
				key: 'all'
			}
		],
		[
			'400 on a malformed parameter: catalog picture',
			{
				route: 'catalog/products/[id]/picture',
				verb: 'GET',
				path: '/catalog/products/ref-product/picture?picture=bogus',
				params: { id: 'ref-product' },
				key: 'all'
			}
		],
		[
			'400 on a malformed parameter: paid orders',
			{ route: 'orders/paid', verb: 'GET', path: '/orders/paid?limit=abc', key: 'all' }
		],
		[
			'400 on a malformed parameter: PoS catalog',
			{ route: 'pos/products', verb: 'GET', path: '/pos/products?picture=bogus', key: 'all' }
		],
		['401 without a key', { route: 'orders', verb: 'GET', path: '/orders' }],
		[
			'403 without the right',
			{
				route: 'orders',
				verb: 'POST',
				path: '/orders',
				key: 'orders-read-only',
				body: { orders: [] }
			}
		],
		[
			'400 on a malformed batch',
			{ route: 'orders', verb: 'POST', path: '/orders', key: 'all', body: { orders: [] } }
		],
		[
			'orders (write)',
			{
				route: 'orders',
				verb: 'POST',
				path: '/orders',
				key: 'all',
				body: {
					orders: [
						{
							externalOrderId: 'ref-write-1',
							currency: 'EUR',
							items: [{ productId: 'ref-product', quantity: 1 }],
							payments: [
								{
									method: 'point-of-sale',
									status: 'paid',
									amountMinor: 10000,
									currency: 'EUR',
									externalPaymentId: 'ref-pay-1'
								}
							]
						}
					]
				}
			}
		],
		[
			'orders/{orderId}/labels',
			{
				route: 'orders/[orderId]/labels',
				verb: 'POST',
				path: '/orders/ref-order-1/labels',
				params: { orderId: 'ref-order-1' },
				key: 'all',
				body: { labelId: 'ref-label' }
			}
		],
		[
			'orders/{orderId}/notes',
			{
				route: 'orders/[orderId]/notes',
				verb: 'POST',
				path: '/orders/ref-order-1/notes',
				params: { orderId: 'ref-order-1' },
				key: 'all',
				body: { content: 'Wristband handed over' }
			}
		],
		[
			'pos/orders (write)',
			{ route: 'pos/orders', verb: 'POST', path: '/pos/orders', key: 'all', body: [sale] }
		]
	];

	const captured: Record<string, CapturedResponse> = {};
	try {
		for (const [name, call] of calls) {
			captured[name] = await capture(call, secrets);
			closeAllStreams();
			resetPaidOrderStreamHub();
		}
	} finally {
		closeAllStreams();
		resetPaidOrderStreamHub();
	}
	return captured;
}

function isCaptured(value: unknown): value is CapturedResponse {
	return (
		typeof value === 'object' &&
		value !== null &&
		'status' in value &&
		'headers' in value &&
		'body' in value
	);
}

const ISO_DATE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OBJECT_ID = /^[0-9a-f]{24}$/;

/**
 * Keeps what a response says and drops what changes on every run: the dates the call itself made,
 * the identifiers it minted and the signed positions of the streams. The fixtures are dated 2020,
 * so a date from that year is a fixture and is kept.
 */
export function steady(value: unknown): unknown {
	if (isCaptured(value)) {
		const body = steady(value.body);
		// The validator hashes the body as sent, signed positions included: it moves when they do.
		const etag = JSON.stringify(body).includes('<position>') ? '<etag>' : value.headers.etag;
		return { ...value, headers: { ...value.headers, ...(etag && { etag }) }, body };
	}
	if (typeof value === 'string') {
		if (ISO_DATE.test(value)) {
			return value.startsWith('2020-') ? value : '<date>';
		}
		if (UUID.test(value)) {
			return '<uuid>';
		}
		if (OBJECT_ID.test(value)) {
			return '<oid>';
		}
		// An event stream is text: its ids are signed positions, its heartbeats are not events.
		return value
			.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
			.replace(/^id: .+$/gm, 'id: <position>')
			.replace(/"(\d{4}-\d\d-\d\dT[\d:.]+Z)"/g, (all, date: string) =>
				date.startsWith('2020-') ? all : '"<date>"'
			)
			.replace(/"orderId":"[0-9a-f-]{36}"/g, '"orderId":"<uuid>"');
	}
	if (Array.isArray(value)) {
		return value.map(steady);
	}
	if (value && typeof value === 'object') {
		return Object.fromEntries(
			Object.entries(value).map(([key, child]) => [
				key,
				['nextCursor', 'lastEventId'].includes(key) && typeof child === 'string'
					? '<position>'
					: steady(child)
			])
		);
	}
	return value;
}
