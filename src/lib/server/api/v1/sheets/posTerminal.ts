import { z } from 'zod';
import { POS_ACTIONS } from '$lib/types/PosAction';
import { posAuthorizeRequestSchema } from '../pos/schemas';
import { forbidden, unauthorized } from './params';
import type { ResponseSpec, RouteSheet } from './routeSheet';
import { errorEnvelope } from './shared';

/** What the be-BOP-pos app calls on a paired terminal, beside the sales it pushes. */
const TAGS = ['pos'];

export const posPingBodySchema = z.object({
	ok: z.literal(true),
	device: z.object({ name: z.string().describe('The name of the API key the terminal holds.') }),
	shop: z.object({ name: z.string() })
});
export type PosPingBody = z.infer<typeof posPingBodySchema>;

export const pingPosSheet: RouteSheet = {
	path: '/api/v1/pos/ping',
	method: 'get',
	operationId: 'pingPos',
	tags: TAGS,
	summary: 'Check that a terminal is paired',
	description: 'Answers with the name of the key the terminal holds and the name of the shop.',
	scope: 'pos:read',
	responses: {
		'200': {
			description: 'The terminal is paired with this shop.',
			schema: {
				zod: posPingBodySchema,
				patch: {
					properties: {
						device: { properties: { name: { example: 'Bar terminal' } } },
						shop: { properties: { name: { example: 'My shop' } } }
					}
				}
			}
		},
		'401': unauthorized,
		'403': forbidden()
	}
};

const posOperatorSchema = z.object({
	id: z.string(),
	alias: z.string(),
	actions: z.array(z.enum(POS_ACTIONS)).describe('What the operator may do on a terminal.')
});

export const posOperatorsBodySchema = z.object({ operators: z.array(posOperatorSchema) });
export type PosOperatorsBody = z.infer<typeof posOperatorsBodySchema>;

export const listPosOperatorsSheet: RouteSheet = {
	path: '/api/v1/pos/operators',
	method: 'get',
	operationId: 'listPosOperators',
	tags: TAGS,
	summary: 'List the operators who may sign in on a terminal',
	description: 'Every operator with a PIN or a badge, and the actions each may take.',
	scope: 'pos:read',
	responses: {
		'200': { description: 'The operators.', schema: posOperatorsBodySchema },
		'401': unauthorized,
		'403': forbidden()
	}
};

export const posAuthorizeBodySchema = z.object({
	allowed: z.literal(true),
	operator: z.object({ id: z.string(), alias: z.string() })
});
export type PosAuthorizeBody = z.infer<typeof posAuthorizeBodySchema>;

const refused = (description: string): ResponseSpec => ({ description, schema: errorEnvelope });

export const authorizePosOperatorSheet: RouteSheet = {
	path: '/api/v1/pos/operators/authorize',
	method: 'post',
	operationId: 'authorizePosOperator',
	tags: TAGS,
	summary: 'Check that an operator may take an action',
	description:
		'The operator is named, then proves it with their PIN or their badge: a badge opens only ' +
		'the operator it was written for.',
	scope: 'pos:read',
	requestBody: {
		schema: posAuthorizeRequestSchema,
		example: { action: 'unlock', operatorId: '6650f1c2a4b5c6d7e8f90123', pin: '4821' }
	},
	responses: {
		'200': { description: 'The operator may take the action.', schema: posAuthorizeBodySchema },
		'400': refused('Send an action, an operatorId, and a pin or a badge.'),
		'401': refused('Wrong PIN, or not the badge of this operator; or no valid API key.'),
		'403': refused('The operator may not take this action; or the key lacks the right.')
	}
};

export const posConnectionTokenBodySchema = z.object({
	secret: z.string().describe('The connection token for the Stripe Terminal SDK.'),
	location: z.string().describe('The Stripe Location the terminal connects to.')
});
export type PosConnectionTokenBody = z.infer<typeof posConnectionTokenBodySchema>;

export const createPosConnectionTokenSheet: RouteSheet = {
	path: '/api/v1/pos/stripe/connection-token',
	method: 'post',
	operationId: 'createPosConnectionToken',
	tags: TAGS,
	summary: 'Get a Stripe Terminal connection token',
	description:
		"Made from the shop's Stripe settings, with the Stripe Location the terminal connects to, " +
		'created if the account has none.',
	scope: 'pos:write',
	responses: {
		'200': { description: 'The token and its Location.', schema: posConnectionTokenBodySchema },
		'401': unauthorized,
		'403': forbidden(),
		'501': refused('Stripe Terminal is not set up, or the shop has no address under Identity.')
	}
};
