import type { RouteSheet } from './routeSheet';

export const docsPageSheet: RouteSheet = {
	path: '/api/v1/docs',
	method: 'get',
	operationId: 'getDocs',
	tags: ['meta'],
	summary: 'Swagger UI',
	responses: {
		'200': { description: 'HTML Swagger UI pointing at /api/v1/openapi.json' }
	}
};
