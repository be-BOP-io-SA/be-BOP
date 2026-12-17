import { z } from 'zod';
import { amountMinorSchema, currencySchema } from '../schemas/orders-write';
import type { CatalogPictureDto } from '../catalog/pictures';
import type { CatalogProductDto } from '../catalog/dto';
import {
	etagResponseHeaders,
	forbidden,
	ifNoneMatchParam,
	internalError,
	maintenance,
	malformedParameter,
	notFound,
	notModified,
	pictureParams,
	rateLimited,
	unauthorized
} from './params';
import type { RouteSheet, SchemaSpec } from './routeSheet';
import type { Exactly } from './typeCheck';

const pictureSizeSchema = z.object({
	url: z.string().url(),
	width: z.number().int(),
	height: z.number().int()
});

export const catalogPictureSchema = z
	.object({
		url: z.string().url().describe('The lowest resolution — what to render by default.'),
		width: z.number().int(),
		height: z.number().int(),
		formats: z
			.array(pictureSizeSchema)
			.describe(
				'Every size, smallest first. The top-level url is the first of these; pick another ' +
					'instead of upscaling a thumbnail. A source small enough that be-BOP never ' +
					'downscaled it yields a single entry.'
			)
	})
	.describe(
		"A product's main picture — its first, on the same ranking the PoS uses — in every size " +
			'be-BOP generated for it. Absent from a product that has none. The links point at ' +
			'be-BOP, never at object storage: a presigned bucket URL proves the caller is authorized ' +
			'without proving it can reach the bucket, and be-BOP is routinely deployed with S3 on a ' +
			'private address.'
	);

/** What the document shows as an example, which zod cannot carry. */
const catalogPictureExamples = {
	properties: {
		url: { example: 'https://shop.example/api/v1/catalog/products/tartiflette/picture/128' },
		formats: {
			items: {
				properties: {
					url: { example: 'https://shop.example/api/v1/catalog/products/tartiflette/picture/512' }
				}
			}
		}
	}
};
export const catalogPicture: SchemaSpec = {
	zod: catalogPictureSchema,
	patch: catalogPictureExamples
};

const priceSchema = z.object({ amountMinor: amountMinorSchema, currency: currencySchema });

export const catalogProductSchema = z.object({
	id: z.string(),
	alias: z.array(z.string()),
	type: z.enum(['resource', 'subscription', 'donation']),
	name: z.string(),
	shortDescription: z.string(),
	price: priceSchema,
	vatRate: z
		.number()
		.describe(
			'VAT rate as a percentage, resolved against the shop country. `price` excludes it: ' +
				'what a customer pays is `price × (1 + vatRate / 100)`. Resolved server-side from ' +
				"the product's VAT profile so a caller cannot compute it differently from be-BOP; a " +
				'VAT-free shop publishes 0.'
		),
	payWhatYouWant: z.boolean(),
	shipping: z.boolean(),
	tagIds: z.array(z.string()),
	hasVariations: z.boolean(),
	variationLabels: z
		.object({
			names: z.record(z.string(), z.string()),
			values: z.record(z.string(), z.record(z.string(), z.string()))
		})
		.optional()
		.describe(
			'Display names of the variation families (`names`, by family) and of their values ' +
				'(`values`, by family then value).'
		),
	variations: z
		.record(z.string(), z.array(z.string()))
		.optional()
		.describe(
			'The values the product offers in each variation family, by family name. Absent when ' +
				'the product has none.'
		),
	variationPrices: z
		.record(z.string(), z.record(z.string(), priceSchema))
		.optional()
		.describe(
			'What a value adds to the product price, by family then value, only for the values ' +
				'where it is not zero. Absent when no value adds anything.'
		),
	picture: catalogPictureSchema.optional(),
	stock: z.object({ available: z.number().int() }).optional()
});

const catalogProductExamples = {
	properties: {
		vatRate: { example: 8.1 },
		variations: { example: { key: ['3Qz8yTaVbNk7', 'Rf2mWpXs9Lq4'], amount: ['10', '20', '50'] } },
		variationPrices: { example: { amount: { '20': { amountMinor: 1000, currency: 'CHF' } } } }
	}
};
export const catalogProduct: SchemaSpec = {
	zod: catalogProductSchema,
	patch: catalogProductExamples
};

const pageSchema = z.object({ limit: z.number().int(), nextCursor: z.string().nullable() });

export const catalogListSchema = z.object({
	ok: z.boolean(),
	language: z.string(),
	products: z.array(catalogProductSchema),
	page: pageSchema
});
export type CatalogListBody = z.infer<typeof catalogListSchema>;

export const catalogProductResponseSchema = z.object({
	ok: z.boolean(),
	language: z.string(),
	product: catalogProductSchema
});
export type CatalogProductBody = z.infer<typeof catalogProductResponseSchema>;

export const catalogPictureResponseSchema = z.object({
	ok: z.boolean(),
	picture: catalogPictureSchema
});
export type CatalogPictureBody = z.infer<typeof catalogPictureResponseSchema>;

/** The compiler holds each schema to the type the code builds the answer from. */
export const catalogProductIsExact: Exactly<
	z.infer<typeof catalogProductSchema>,
	CatalogProductDto
> = true;
export const catalogPictureIsExact: Exactly<
	z.infer<typeof catalogPictureSchema>,
	CatalogPictureDto
> = true;

const catalogScope = 'catalog:read' as const;

export const listCatalogProductsSheet: RouteSheet = {
	path: '/api/v1/catalog/products',
	method: 'get',
	operationId: 'listCatalogProducts',
	tags: ['catalog'],
	summary: 'List catalog products',
	scope: catalogScope,
	parameters: [
		...pictureParams,
		{
			name: 'type',
			in: 'query',
			schema: { type: 'string', enum: ['resource', 'subscription', 'donation'] }
		},
		{
			name: 'tags',
			in: 'query',
			schema: { type: 'string' },
			description: 'Comma-separated tag ids'
		},
		{
			name: 'limit',
			in: 'query',
			schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 }
		},
		{ name: 'cursor', in: 'query', schema: { type: 'string' } },
		ifNoneMatchParam,
		{ name: 'lang', in: 'query', schema: { type: 'string' }, description: 'Locale (en, fr, …)' }
	],
	responses: {
		'200': {
			description: 'Catalog page',
			headers: etagResponseHeaders,
			schema: { ref: 'CatalogListResponse' }
		},
		'304': notModified,
		'400': malformedParameter,
		'401': unauthorized,
		'403': forbidden(),
		'429': rateLimited,
		'503': maintenance,
		'500': internalError
	}
};

export const getCatalogProductSheet: RouteSheet = {
	path: '/api/v1/catalog/products/{id}',
	method: 'get',
	operationId: 'getCatalogProduct',
	tags: ['catalog'],
	summary: 'Get one catalog product',
	scope: catalogScope,
	parameters: [
		...pictureParams,
		{ name: 'id', in: 'path', required: true, schema: { type: 'string' } },
		{ name: 'lang', in: 'query', schema: { type: 'string' } },
		ifNoneMatchParam
	],
	responses: {
		'200': {
			description: 'Product',
			headers: etagResponseHeaders,
			schema: { ref: 'CatalogProductResponse' }
		},
		'304': notModified,
		'404': notFound('Product not found or not visible'),
		'400': malformedParameter,
		'401': unauthorized,
		'403': forbidden(),
		'429': rateLimited,
		'503': maintenance,
		'500': internalError
	}
};

export const getCatalogProductPictureSheet: RouteSheet = {
	path: '/api/v1/catalog/products/{id}/picture',
	method: 'get',
	operationId: 'getCatalogProductPicture',
	tags: ['catalog'],
	summary: "Where a product's picture lives, in every size",
	description:
		'JSON, like the rest of this surface: it answers which sizes exist and where, not "give ' +
		'me the bytes". The bytes come from the links it returns, which point at ' +
		'`/api/v1/catalog/products/{id}/picture/{width}`. ' +
		'The same object is embedded in `CatalogProduct.picture`; this exists for a caller that ' +
		"wants one product's sizes without re-reading a catalog page.",
	scope: catalogScope,
	parameters: [
		...pictureParams,
		{
			name: 'id',
			in: 'path',
			required: true,
			schema: { type: 'string' },
			description: 'Product id or alias, as accepted by /api/v1/catalog/products/{id}.'
		},
		ifNoneMatchParam
	],
	responses: {
		'200': {
			description: "The product's main picture and every size be-BOP generated for it.",
			headers: etagResponseHeaders,
			schema: catalogPictureResponseSchema
		},
		'304': notModified,
		'400': malformedParameter,
		'401': unauthorized,
		'403': forbidden(),
		'404': notFound('Product not found, not visible, or without a picture'),
		'429': {
			...rateLimited,
			description: 'Rate limited.',
			headers: {
				'Retry-After': {
					description: 'Seconds to wait before retrying.',
					schema: { type: 'integer', minimum: 1 }
				}
			}
		},
		'500': internalError
	}
};

export const getCatalogProductPictureSizeSheet: RouteSheet = {
	path: '/api/v1/catalog/products/{id}/picture/{width}',
	method: 'get',
	operationId: 'getCatalogProductPictureSize',
	tags: ['catalog'],
	summary: 'One size of a product picture',
	description:
		'The image bytes for one of the widths `picture.formats` lists. The storefront serves ' +
		'the same objects from `/picture/raw`, but that route lives in the app route group, which ' +
		'headless mode gates or bypasses (#2616) — an API linking there would break in exactly ' +
		'the mode it exists for. ' +
		'Unauthenticated, because a custom storefront renders these in a browser and a key would ' +
		'break every plain `<img src>`. Access is bounded by product visibility instead: an image ' +
		'is reachable only for a product the catalog would name.',
	parameters: [
		{
			name: 'id',
			in: 'path',
			required: true,
			schema: { type: 'string' },
			description: 'Product id or alias.'
		},
		{
			name: 'width',
			in: 'path',
			required: true,
			schema: { type: 'integer', minimum: 1 },
			description:
				'One of the widths `picture.formats` lists. A width be-BOP never generated is a 404 ' +
				'rather than a silent substitution.'
		}
	],
	responses: {
		'200': {
			description: 'The image.',
			contentType: 'image/webp',
			schema: { zod: z.string(), patch: { format: 'binary' } }
		},
		'302': {
			description:
				'Redirect to the object store, when the shop does not proxy downloads through be-BOP.'
		},
		'404': notFound(
			'Product not found, not visible, without a picture, or without one in that size'
		),
		'500': internalError
	}
};
