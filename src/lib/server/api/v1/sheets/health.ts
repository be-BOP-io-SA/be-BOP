import { z } from 'zod';
import type { RouteSheet } from './routeSheet';

export const healthBodySchema = z.object({ ok: z.boolean(), version: z.string() });
export type HealthBody = z.infer<typeof healthBodySchema>;

export const healthSheet: RouteSheet = {
	path: '/api/v1/health',
	method: 'get',
	operationId: 'getHealth',
	tags: ['health'],
	summary: 'Health check',
	responses: {
		'200': {
			description: 'Service is up',
			schema: {
				zod: healthBodySchema,
				patch: { properties: { ok: { example: true }, version: { example: 'v1' } } }
			}
		}
	}
};
