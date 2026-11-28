import { z } from 'zod';
import type { RouteSheet } from './routeSheet';

export const contractSheet: RouteSheet = {
	path: '/api/v1/openapi.json',
	method: 'get',
	operationId: 'getOpenApi',
	tags: ['meta'],
	summary: 'OpenAPI document',
	responses: {
		'200': { description: 'OpenAPI 3 JSON', schema: z.record(z.unknown()) }
	}
};
