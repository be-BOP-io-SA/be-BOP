import { z } from 'zod';
import { CURRENCIES } from '$lib/types/Currency';
import { LNURL_WITHDRAW_STATUSES } from '$lib/types/LnurlWithdraw';
import { withdrawRequestSchema } from '../schemas/withdrawals';
import { forbidden, notFound, unauthorized } from './params';
import type { RouteSheet } from './routeSheet';
import { errorEnvelope } from './shared';

const withdrawalResponseSchema = z.object({
	ok: z.literal(true),
	withdrawId: z.string(),
	lnurl: z
		.string()
		.describe('LUD-01 address (LNURL1…): what a wallet expects when it is handed text.'),
	lnurlw: z.string().describe('The same address as an `lnurlw://` link.'),
	url: z.string(),
	qrCodeUrl: z.string().describe('The code as an SVG image.'),
	qrCodeSvg: z.string().optional().describe('The code as SVG, when `includeQrCode` is true.'),
	minSat: z.number().int(),
	maxSat: z.number().int(),
	requested: z
		.object({
			currency: z.enum(CURRENCIES),
			amount: z.number(),
			minAmount: z.number().optional()
		})
		.optional()
		.describe('What was asked, when it was asked in a currency, so the ticket can print it.'),
	description: z.string(),
	orderId: z.string().optional(),
	expiresAt: z.string(),
	status: z.enum(LNURL_WITHDRAW_STATUSES)
});

export const createWithdrawalSheet: RouteSheet = {
	path: '/api/v1/withdrawals',
	method: 'post',
	operationId: 'createWithdrawal',
	tags: ['withdrawals'],
	summary: 'Offer an LNURL-withdraw the shop pays',
	description:
		'Creates a withdraw the shop honours from its own Lightning node, and answers with the ' +
		'code to show. The amount is named either in sats (`maxSat`, and `minSat` for a range) or ' +
		"in the shop's currency (`amount` with `currency`, and `minAmount`), converted once at the " +
		'current rate. The node is asked whether it can pay the ceiling before the code exists, ' +
		'and again when someone collects: a shop that is unconfigured, unreachable, without an ' +
		'open channel or short on liquidity is refused with 409 and the reason in ' +
		'`details.reason`. Demo scope: phoenixd only, with no fallback to another backend.',
	scope: 'withdraw:write',
	requestBody: {
		schema: withdrawRequestSchema,
		example: { minSat: 1000, maxSat: 5000, description: 'Deposit refund', orderId: 'ord-1' }
	},
	responses: {
		'200': { description: 'The withdraw, and the code to show', schema: withdrawalResponseSchema },
		'400': { description: 'Malformed payload', schema: errorEnvelope },
		'401': unauthorized,
		'403': forbidden('Missing required scope (withdraw:write)'),
		'404': notFound('Named order not found'),
		'409': {
			description:
				'The node cannot hand out sats: `details.reason` is NOT_CONFIGURED, UNREACHABLE, ' +
				'NO_CHANNELS or INSUFFICIENT_LIQUIDITY.',
			schema: errorEnvelope
		},
		'429': { description: 'Rate limited', schema: errorEnvelope }
	}
};
