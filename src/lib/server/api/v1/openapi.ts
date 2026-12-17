import { API_V1_SCOPES } from '$lib/types/ApiV1';
import { routeSheets, sharedSchemas } from './sheets';
import { definedSchemas, pathsOf } from './sheets/toOpenApi';

/**
 * The API document, made from the route sheets in `sheets/`: each operation and each shared schema
 * is described once, there, from the zod schemas the routes validate with. Only what is about the
 * document itself — its title, its tags and how a key authenticates — is written here.
 */
export function buildOpenApiDocument(opts?: { serverUrl?: string }) {
	const scopeDescription =
		'`orders:write` — POST /api/v1/orders. `catalog:read` — GET /api/v1/catalog/products. `orders:read` — GET /api/v1/orders/paid.';

	const servers = opts?.serverUrl
		? [{ url: opts.serverUrl, description: 'This deployment' }]
		: [{ url: '/', description: 'Current host' }];

	// Before the sheets are read: they point at these by name.
	const sharedComponents = definedSchemas(sharedSchemas);

	return {
		openapi: '3.0.3',
		info: {
			title: 'be-BOP Public HTTP API',
			version: 'v1',
			description:
				'Face A — machine-to-machine PoS → be-BOP concentrator. Authenticate with Bearer or X-Api-Key (API key secret only; not a user session). See /api/v1/docs for Swagger UI. ' +
				'The API is off until the shop switches it on in Admin -> API Keys: until then every address ' +
				'of it, this document and the health check included, answers a plain `404 NOT_FOUND`, ' +
				'exactly as an address that does not exist, and a device must not take that for a ' +
				'temporary condition. Scopes: ' +
				scopeDescription
		},
		servers,
		tags: [
			{ name: 'health', description: 'Liveness / readiness' },
			{ name: 'catalog', description: 'Catalog read' },
			{ name: 'orders', description: 'Order write (batch), paid-order poll and paid-order stream' },
			{ name: 'meta', description: 'API metadata' },
			{
				name: 'pos',
				description:
					"be-BOP's point-of-sale surface, for a register or any system that sells on be-BOP's " +
					'behalf. Its own `pos:*` scopes, so a register credential unlocks this and nothing else. ' +
					'Same authentication as the rest of v1; the wire shapes differ because a register does: ' +
					'product slugs, whole documents instead of paginated envelopes, and payloads carrying ' +
					'only what a register acts on. Amounts are integers in minor units, as everywhere in v1.'
			},
			{
				name: 'withdrawals',
				description: 'LNURL-withdraw: sats the shop pays from its own Lightning node'
			}
		],
		paths: pathsOf(routeSheets),
		components: {
			schemas: sharedComponents,
			securitySchemes: {
				BearerAuth: {
					type: 'http',
					scheme: 'bearer',
					bearerFormat: 'API key',
					description:
						'Authorization: Bearer <secret> (bebop_ak_{live|test}_…). API key only — not a user session. Grantable scopes: ' +
						API_V1_SCOPES.join(', ') +
						'. ' +
						scopeDescription
				},
				ApiKeyAuth: {
					type: 'apiKey',
					in: 'header',
					name: 'X-Api-Key',
					description:
						'X-Api-Key: <secret>. Same secret as Bearer. Scopes: ' + API_V1_SCOPES.join(', ') + '.'
				}
			}
		}
	};
}

export type OpenApiDocument = ReturnType<typeof buildOpenApiDocument>;
