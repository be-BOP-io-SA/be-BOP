import { json, type RequestHandler } from '@sveltejs/kit';
import { apiV1Handler, apiV1OptionsHandler } from '$lib/server/api/v1/handler';
import { requireApiKey } from '$lib/server/api/v1/auth';
import { apiError } from '$lib/server/api/v1/errors';
import { checkRateLimit } from '$lib/server/rateLimit';
import { collections } from '$lib/server/database';
import {
	checkWithdrawReadiness,
	createLnurlWithdraw,
	withdrawAmountToSat,
	withdrawQrCodeSvg,
	withdrawUrls
} from '$lib/server/lnurlWithdraw';
import { withdrawRequestSchema } from '$lib/server/api/v1/schemas/withdrawals';
import { createWithdrawalSheet } from '$lib/server/api/v1/sheets/withdrawals';

export { trailingSlash } from '$lib/server/api/v1/trailing-slash';

export const OPTIONS: RequestHandler = apiV1OptionsHandler;

/** Short on purpose: a code left on a counter is sats anyone can take. Override with expiresInSeconds. */
const DEFAULT_EXPIRY_SECONDS = 5 * 60;

/**
 * Offer a withdraw: the shop's node will pay whoever scans the code, up to `maxSat`.
 *
 * The node is asked whether it can honour the ceiling before the link exists, so a shop that is
 * short, unplugged, unconfigured or without a channel learns it here rather than leaving a
 * customer with a code that fails in their hand. It is asked again when the code is used.
 */
export const POST: RequestHandler = apiV1Handler(async (event) => {
	const apiKeyOrError = await requireApiKey(event, createWithdrawalSheet.scope);
	if (apiKeyOrError instanceof Response) {
		return apiKeyOrError;
	}
	const apiKey = apiKeyOrError;

	const limit = checkRateLimit(apiKey._id.toString(), 'api.v1.withdraw.write', 30, { minutes: 1 });
	if (limit.limited) {
		return apiError(429, 'RATE_LIMITED', 'Too many requests for this API key', undefined, {
			'Retry-After': String(limit.retryAfterSeconds)
		});
	}

	let body: unknown;
	try {
		body = await event.request.json();
	} catch {
		return apiError(400, 'VALIDATION_ERROR', 'Request body must be JSON');
	}

	const parsed = withdrawRequestSchema.safeParse(body);
	if (!parsed.success) {
		return apiError(400, 'VALIDATION_ERROR', 'Invalid withdraw payload', parsed.error.format());
	}

	const { description, orderId, amount, minAmount, currency } = parsed.data;

	let maxSat: number;
	let minSat: number;

	if (amount !== undefined && currency !== undefined) {
		const converted = withdrawAmountToSat(amount, currency);
		if ('error' in converted) {
			return apiError(400, 'VALIDATION_ERROR', converted.error);
		}
		const convertedMin =
			minAmount !== undefined ? withdrawAmountToSat(minAmount, currency) : converted;
		if ('error' in convertedMin) {
			return apiError(400, 'VALIDATION_ERROR', convertedMin.error);
		}

		maxSat = converted.sat;
		minSat = convertedMin.sat;

		// The sats ceiling is a hard limit of the endpoint, whichever way the amount was named.
		if (maxSat > 100_000_000) {
			return apiError(
				400,
				'VALIDATION_ERROR',
				`${amount} ${currency} converts to ${maxSat} sat, over the 100000000 sat ceiling`
			);
		}
	} else {
		maxSat = parsed.data.maxSat as number;
		minSat = parsed.data.minSat ?? maxSat;
	}

	if (orderId) {
		const order = await collections.orders.findOne({ _id: orderId }, { projection: { _id: 1 } });
		if (!order) {
			return apiError(404, 'NOT_FOUND', `Order not found: ${orderId}`);
		}
	}

	// The ceiling is what the shop must be able to pay: the wallet is free to ask for it.
	const readiness = await checkWithdrawReadiness(maxSat);
	if (!readiness.ready) {
		return apiError(409, 'WITHDRAW_UNAVAILABLE', readiness.message, {
			reason: readiness.blocker,
			...(readiness.details ?? {})
		});
	}

	const withdraw = await createLnurlWithdraw({
		minSat,
		maxSat,
		description: description ?? 'be-BOP withdraw',
		apiKeyId: apiKey._id,
		...(orderId && { orderId }),
		...(currency && { requestedAmount: amount, requestedCurrency: currency }),
		expiresInSeconds: parsed.data.expiresInSeconds ?? DEFAULT_EXPIRY_SECONDS
	});

	const { url, lnurl, lnurlw } = withdrawUrls(withdraw._id);

	return json({
		ok: true,
		withdrawId: withdraw._id,
		/** LUD-01 address: what a wallet expects when it is handed text rather than a link. */
		lnurl,
		lnurlw,
		url,
		qrCodeUrl: `${url}/qrcode`,
		...(parsed.data.includeQrCode && { qrCodeSvg: await withdrawQrCodeSvg(withdraw._id) }),
		minSat: withdraw.minSat,
		maxSat: withdraw.maxSat,
		/** Echo of what was asked, when it was asked in a currency, so the ticket can print it. */
		...(currency && {
			requested: {
				currency,
				amount,
				...(minAmount !== undefined && { minAmount })
			}
		}),
		description: withdraw.description,
		...(withdraw.orderId && { orderId: withdraw.orderId }),
		expiresAt: withdraw.expiresAt.toISOString(),
		status: withdraw.status
	});
});
