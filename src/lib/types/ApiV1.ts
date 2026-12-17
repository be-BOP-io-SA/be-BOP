/**
 * Public HTTP API v1 shared types (issue 2687).
 * Lives under $lib/types (not server) so domain models can reference scopes
 * without a server → types import inversion.
 */

import type { OrderPaymentStatus } from './Order';

/**
 * Two axes, neither implying the other.
 *
 * `pos:*` unlocks the point-of-sale surface and nothing else: the general `orders:read` returns
 * every order including unpaid ones with their full lines, far more than a register needs.
 *
 * `*:stream` is separate from `*:read` because holding a Server-Sent Events connection open is a
 * different privilege from reading a page: it occupies a connection slot and a share of the change
 * stream for as long as it lasts. A credential that may poll is not automatically one that may
 * camp on the server.
 */
export const API_V1_SCOPES = [
	'orders:write',
	'catalog:read',
	'orders:read',
	'orders:stream',
	'pos:read',
	'pos:write',
	'pos:stream',
	/** Hand out sats: create an LNURL-withdraw the shop's node will pay. */
	'withdraw:write'
] as const;
export type ApiV1Scope = (typeof API_V1_SCOPES)[number];

export const API_V1_WARNING_CODES = [
	/** A product be-BOP does not know, sent with its price while the third party sets the prices. */
	'PRODUCT_MISSING',
	'AMOUNT_MISMATCH',
	'POS_LABEL_UNKNOWN',
	'PAYMENT_SYNC_FAILED',
	/** The till sent a price that differs from what be-BOP would have charged. */
	'PRICE_OVERRIDE',
	/** A label the payload asked for does not exist in the shop. The order is written without it. */
	'LABEL_MISSING',
	/** `notifications: false` was sent by a key that may not turn notifications off. */
	'NOTIFICATIONS_NOT_DISABLED'
] as const;
export type ApiV1WarningCode = (typeof API_V1_WARNING_CODES)[number];

/**
 * One call, one order: there is no status for a replay. An `externalOrderId` the key already sent is
 * `failed` with the `DUPLICATE_EXTERNAL_ORDER_ID` error, unless the key accepts several orders per id.
 */
export const API_V1_RESULT_STATUSES = ['created', 'failed'] as const;

/** Per-command error code of an order write whose `externalOrderId` this key already sent. */
export const API_V1_DUPLICATE_EXTERNAL_ORDER_ID = 'DUPLICATE_EXTERNAL_ORDER_ID';
/**
 * Per-command error code of an order write that met another write of the same `externalOrderId`
 * still running: no order exists for it yet, so the caller sends it again.
 */
export const API_V1_EXTERNAL_ORDER_ID_IN_PROGRESS = 'EXTERNAL_ORDER_ID_IN_PROGRESS';
export type ApiV1ResultStatus = (typeof API_V1_RESULT_STATUSES)[number];

export const API_V1_BATCH_STATUSES = ['ok', 'ok_with_warnings', 'ok_with_errors'] as const;
export type ApiV1BatchStatus = (typeof API_V1_BATCH_STATUSES)[number];

export const API_V1_ERROR_CODES = [
	'UNAUTHORIZED',
	'FORBIDDEN',
	'VALIDATION_ERROR',
	'RATE_LIMITED',
	'NOT_FOUND',
	'NOT_IMPLEMENTED',
	'INTERNAL_ERROR',
	'MAINTENANCE',
	/** The Lightning node cannot hand out sats right now — see `details.reason`. */
	'WITHDRAW_UNAVAILABLE'
] as const;
export type ApiV1ErrorCode = (typeof API_V1_ERROR_CODES)[number];

export type ApiV1Warning = {
	code: ApiV1WarningCode;
	message: string;
	productId?: string;
	details?: Record<string, unknown>;
};

export type ApiV1OrderResult = {
	externalOrderId: string;
	status: ApiV1ResultStatus;
	orderId?: string;
	/**
	 * Where the order stands once written. `created` only says an order exists: it is `paid` when
	 * the payment sent covers what be-BOP expected, and `pending` otherwise.
	 */
	orderStatus?: OrderPaymentStatus;
	warnings?: ApiV1Warning[];
	error?: {
		code: string;
		message: string;
		details?: Record<string, unknown>;
	};
};

export type ApiV1OrdersWriteResponse = {
	ok: boolean;
	status: ApiV1BatchStatus;
	results: ApiV1OrderResult[];
};

/** Subset of ApiKey attached to event.locals after successful /api/v1 auth. */
export type AuthenticatedApiKey = {
	_id: import('mongodb').ObjectId;
	name: string;
	scopes: ApiV1Scope[];
	keyPrefix: string;
	/** Event streams this key may hold open at once. Undefined means no ceiling. */
	maxConcurrentStreams?: number;
	/** Seconds a stream of this key stays open. Undefined means the server never closes it. */
	streamLifetimeSeconds?: number;
	/** The key only reaches the orders it wrote itself. Undefined means every order. */
	ownOrdersOnly?: boolean;
	/** A write on an `externalOrderId` already received creates its own order, unless its date is the same too. */
	acceptDuplicateExternalOrderIds?: boolean;
	/** An order written with `notifications: false` notifies nobody. Undefined: the request is ignored. */
	canDisableNotifications?: boolean;
};

/** Resource prefix of a scope (`orders:read` → `orders`). */
export function scopeCategory(scope: string): string {
	const i = scope.indexOf(':');
	return i === -1 ? scope : scope.slice(0, i);
}

export type ScopeCategoryGroup = { category: string; scopes: string[] };

/** Group Face A scopes by resource so read+write of the same prefix sit together. */
export function groupScopesByCategory(scopes: readonly string[]): ScopeCategoryGroup[] {
	const map = new Map<string, string[]>();
	for (const scope of scopes) {
		const category = scopeCategory(scope);
		const list = map.get(category) ?? [];
		list.push(scope);
		map.set(category, list);
	}
	return [...map.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([category, grouped]) => ({
			category,
			scopes: [...grouped].sort((a, b) => a.localeCompare(b))
		}));
}
