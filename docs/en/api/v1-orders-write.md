# API v1 — Orders write

External point-of-sale (PoS) systems can push orders into be-BOP through an authenticated HTTP API. be-BOP acts as a concentrator: each external PoS keeps its own order id and payment mean; be-BOP stores a canonical copy.

This document is the contract for POST /api/v1/orders. Implementation lands in stages (GitHub issue 2687):

| Lot | Scope                                              | Status target         |
| --- | -------------------------------------------------- | --------------------- |
| A   | Contract, Zod schemas, types                       | Done in this PR track |
| B   | API keys (hash, scripts, DB)                       | Done in this PR track |
| C   | Middleware, health, stub orders route (501)        | Done in this PR track |
| D   | Persistence, stock, paid sync, idempotence runtime | Done in this PR track |

See also [ADR: batch semantics](./adr-2687-batch-semantics.md), [architecture](./v1-architecture.md), and [ADR: two API faces](./adr-api-faces.md).

## Endpoint

Public URLs (routes under `src/routes/api/v1/**`, outside the `(app)` group; public path remains `/api/v1/...`):

- POST /api/v1/orders
- OPTIONS /api/v1/orders
- GET /api/v1/health
- GET /api/v1/openapi.json
- GET /api/v1/docs (Swagger UI)

Catalog read: `GET /api/v1/catalog/products` (scope `catalog:read`). Paid-order read: `GET /api/v1/orders/paid` (scope `orders:read`).

## Authentication

Provide one of:

- Authorization header with Bearer scheme and the API secret
- X-Api-Key header with the API secret

Secrets look like bebop*ak*{base64url}. Keys are created and revoked in the admin UI (Settings → API Keys, super-admin only). Required scope for this endpoint: orders:write.

Machine-readable contract: GET /api/v1/openapi.json. Interactive viewer: GET /api/v1/docs (Swagger UI, CDN assets). The contract is generated from the route sheets in `src/lib/server/api/v1/sheets`: each operation is described there once. The zod schemas the routes validate with describe the requests; the answers are described by schemas that a test holds to the real answers of the routes. The route reads the scope it asks for from the same sheet.

Keys are stored as SHA-256 of the secret alone (no server-side pepper). The secret is shown once at creation and never logged. Known risk: a DB leak enables offline brute-force of secrets — see architecture doc.

## CORS (D9)

Allowed origins come from **admin runtime config** `runtimeConfig.apiV1.corsOrigins` (Settings → API Keys, super-admin). Empty allowlist = no cross-origin access. Authenticated routes never use a wildcard `Access-Control-Allow-Origin`. OPTIONS returns 204.

The allowlist is stored in the database (`runtimeConfig.apiV1.corsOrigins`) and edited in Admin → API Keys. It is the single source of truth: no environment variable seeds or overrides it.

## Rate limiting

- IP safety net on `/api/v1/*` (hooks), envelope `RATE_LIMITED` + CORS.
  Excludes `GET /api/v1/health`, `GET /api/v1/openapi.json`, `GET /api/v1/docs` and `OPTIONS` so monitors / docs / CORS preflights are not starved.
- Per-key token bucket on POST `/api/v1/orders`: 60 requests / minute (`RATE_LIMITED` + CORS + `Retry-After: <remaining seconds>`).
- IP safety-net 429s also send `Retry-After: <remaining seconds>` (ceil of window left, minimum 1).

## Maintenance

When `runtimeConfig.isMaintenance` is true:

| Route                                | Behaviour                                              |
| ------------------------------------ | ------------------------------------------------------ |
| `GET /api/v1/health`                 | **200** (probes stay green)                            |
| `GET /api/v1/openapi.json`           | **200** (public read, like health)                     |
| `GET /api/v1/docs`                   | **200** (Swagger UI, like health)                      |
| `OPTIONS /api/v1/*`                  | **204** (CORS preflight)                               |
| `POST /api/v1/orders`                | **503** `MAINTENANCE` (+ CORS when Origin allowlisted) |
| Other authenticated `/api/v1` routes | **503** `MAINTENANCE` — **not** a public exemption     |

Rate limiting remains in-process memory only (no Redis).

## Request body

Example JSON shape:

- orders: array of order commands
- each order: externalOrderId, currency, optional createdAt, items[], payment, optional customFields, optional notifications
- each item: productId, quantity, optional customPrice { amountMinor, currency }
- payment / payments[]: method point-of-sale, status, amountMinor, currency, optional posLabel, **strongly recommended `externalPaymentId` on every payment** (safe PoS retries, reordered `payments[]`, split/add matching)

### Rules (Zod-enforced)

| Rule             | Detail                                                                                                                                                      |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Batch size       | orders length 1-100                                                                                                                                         |
| externalOrderId  | Required, non-empty string. Your reference, kept on the order; one already sent by the key is refused unless the key accepts several orders per id (D2, D3) |
| currencySnapshot | Rejected anywhere in the payload (D4). be-BOP computes snapshots itself                                                                                     |
| Amounts          | Minor units integers (amountMinor) — D4                                                                                                                     |
| payment.method   | v1: point-of-sale only — D5                                                                                                                                 |
| Items            | At least one item; productId + quantity (>= 1) required                                                                                                     |
| customPrice      | Optional per line; authoritative over catalogue price (D8, lot D). `customPrice.currency` and `payment.currency` must equal `order.currency`                |
| customFields     | Optional map; ≤ 50 keys; each key ≤ 100 chars                                                                                                               |
| notifications    | Optional boolean. `false`: be-BOP notifies nobody about this order, neither the customer nor the shop. Webhooks and event streams still carry the order     |
| createdAt        | Optional ISO datetime; rejected if outside ±365 days from server now (`VALIDATION_ERROR`)                                                                   |

## Response (D1 — frozen)

HTTP status is 200 for a successfully authenticated and validated batch that was processed (including partial warnings). There is no 207. Global envelope fields: ok, status (ok | ok_with_warnings | ok_with_errors), results[].

| Global status    | Meaning                                                 |
| ---------------- | ------------------------------------------------------- |
| ok               | Every command succeeded without warnings                |
| ok_with_warnings | At least one warning (e.g. PRODUCT_MISSING)             |
| ok_with_errors   | At least one command failed (others may have succeeded) |

### Per-command status

| Status  | Meaning                                                                                                                       |
| ------- | ----------------------------------------------------------------------------------------------------------------------------- |
| created | New order persisted                                                                                                           |
| failed  | Command rejected (e.g. stock fail — D6; external order id already received from this key — `DUPLICATE_EXTERNAL_ORDER_ID`, D3) |

### Warning codes

| Code                | Meaning                                                                                                                                 |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| PRODUCT_MISSING     | Product id unknown / deleted — order still created with stub + catalog-integrity-warning label                                          |
| AMOUNT_MISMATCH     | `payment.amountMinor` differs from order total computed from lines (truth = lines; not a fail). A lower amount leaves the order pending |
| POS_LABEL_UNKNOWN   | `payment.posLabel` did not match a `posPaymentSubtypes.slug` (order still created)                                                      |
| PAYMENT_SYNC_FAILED | Payment settle/sync threw a domain error after the order row exists — status stays `created` with `orderId`; see `details.domainCode`   |

## Error envelope (non-200)

Shape: { error: { code, message, details? } }

| HTTP | error.code                                                                                                |
| ---- | --------------------------------------------------------------------------------------------------------- |
| 400  | VALIDATION_ERROR                                                                                          |
| 401  | UNAUTHORIZED                                                                                              |
| 403  | FORBIDDEN                                                                                                 |
| 429  | RATE_LIMITED                                                                                              |
| 503  | MAINTENANCE (all authenticated `/api/v1` routes; only health / openapi.json / docs GET + OPTIONS stay up) |
| 500  | INTERNAL_ERROR                                                                                            |

## When an order is paid

`created` only says an order exists. Each result also carries `orderStatus`, where the order stands once written.

An order becomes paid only through the payment routine, when the payment covers the amount be-BOP expected. Nobody sets an order paid by hand, even when the third-party system is the source of truth for prices.

- A payment sent as `paid` for the expected amount, or more, is recorded as paid for the amount sent, and the order is `paid`. So is one short by at most one currency unit (one cent in EUR), the tolerance be-BOP applies to any payment.
- A payment sent as `paid` for less than that is not recorded as paid. The order and its payment stay `pending`, an `AMOUNT_MISMATCH` warning gives both amounts, and the order expires at the shop's payment deadline if nothing completes it.
- A payment sent as `pending` leaves the order `pending`, as before, with no deadline.

Limits of this version: one payment per order. Deposits and several payments on one order are not handled by this rule, and a further payment cannot be added through the API to an order that already exists.

On the point-of-sale surface, `POST /api/v1/pos/orders` answers `success` for a sale whose order is paid and `pending` otherwise, never `success` for an order that is not paid. Each sale result also carries `warnings`, in the same form as `POST /api/v1/orders`, when its write warned about something (such as `NOTIFICATIONS_NOT_DISABLED`); the field is absent otherwise.

## Notifications

`notifications: false` asks be-BOP to notify nobody about the order. It is only followed for an API key with "May turn notifications off" ticked, a setting of the key that is off by default. For any other key the request is ignored: the order is written, be-BOP notifies as for any order, and the result carries a `NOTIFICATIONS_NOT_DISABLED` warning.

The mails the shop gets when a sale moves a challenge or a leaderboard are internal alerts of the admin, not notifications of the order: they are sent whatever this setting says.

## External order id (D2, D3)

One call creates one order. The `externalOrderId` is kept on the order, and it is not unique: by default, an order whose `externalOrderId` this API key already sent is refused — status `failed`, error `DUPLICATE_EXTERNAL_ORDER_ID`, with the existing be-BOP `orderId` in `details` — and the existing order is left exactly as it was. Nothing is reconciled onto it: a failed order is never turned paid by a later call, and a paid payment is never discarded without a signal.

When the order the refusal names has expired, no payment was recorded as paid on it (an amount received that fell short stays noted on its payment): `details.orderExpired: true` is added and the message says so (the code stays `DUPLICATE_EXTERNAL_ORDER_ID`, and the sale is still not sent again). On `POST /api/v1/pos/orders`, the `conflict` result then carries `orderExpired: true`. Every refusal leaves one line in the server log, with the API key, the external id, the existing order and its status.

Two calls carrying the same `externalOrderId` at once write one order: the second waits a few seconds for the first, then gets `DUPLICATE_EXTERNAL_ORDER_ID` naming the order written. If the first is still running after that wait, the second is `failed` with `EXTERNAL_ORDER_ID_IN_PROGRESS` and `details.retryable: true`: no order is known for the id yet, and none may ever be if the first write fails, so the caller sends the command again. On the point-of-sale surface that case fails the request with a 500, which a till retries.

The option "Accept several orders with the same external id" on the API key lifts the refusal: every call then creates its own order, each keeping the `externalOrderId` it was sent with. One case is still refused: an order sent again with the same `externalOrderId` and the same `createdAt` (`soldAt` on the point-of-sale surface) is the same sale, so a batch sent a second time never writes a sale twice; an order sent without `createdAt` cannot be told apart from a new one, and is written each time. The option is only available to a key without a point-of-sale (`pos:*`) right: a till never needs several orders under one external id, so the admin refuses to tick it on such a key, and `POST /api/v1/pos/orders` always answers `conflict` for a reference it already holds.

## Decisions D1-D10

| Id  | Decision                                                                                                                                                                                  |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | HTTP 200 + per-command report. Missing products to created + PRODUCT_MISSING. Global ok_with_warnings when warnings present. No 207.                                                      |
| D2  | `externalOrderId` kept on the order, not unique; one call, one order.                                                                                                                     |
| D3  | An `externalOrderId` already sent by the key is refused (`DUPLICATE_EXTERNAL_ORDER_ID`), unless the key accepts several orders per id. Nothing is ever reconciled onto an existing order. |
| D4  | Amounts in minor units; no client currencySnapshot.                                                                                                                                       |
| D5  | payment.method v1 = point-of-sale only.                                                                                                                                                   |
| D6  | Stock failure fails the command (`failed` + `STOCK_UNAVAILABLE`).                                                                                                                         |
| D7  | Paid / terminal statuses applied synchronously via the same domain helpers as admin (`onOrderPayment` / `onOrderPaymentFailed`) when the existing payment is still pending.               |
| D8  | `customPrice` is charged when the shop makes the third-party system the prioritary source of truth; otherwise the catalogue price is charged.                                             |
| D9  | CORS allowlist via admin `apiV1.corsOrigins`, stored in DB with no env fallback, never wildcard on auth routes.                                                                           |
| D10 | **Lifted:** admin UI for API keys (super-admin) + OpenAPI (`/api/v1/openapi.json`) + Swagger UI (`/api/v1/docs`). Scripts remain available.                                               |

## Runtime behaviour (lot D)

- Orchestration lives in `src/lib/server/api/v1/orders/*` (`writeBatch` / `writeOne`); `+server.ts` only auth / rate-limit / Zod / JSON.
- POS semantics: `onLocation: true`, `shippingAddress: null`, `user.sessionId = api-v1:{apiKeyId}`, `userHasPosOptions: true`.
- **D11:** Face A PoS orders are on-location. `createOrder` does **not** require a shipping address when `onLocation` is true, even if catalog products have `shipping: true` (pickup / deliveryless for address purposes). Delivery fees stay zero unless a shipping address is explicitly provided.
- Missing products: stub `shipping:false`, name `Missing product {id}`, price `customPrice || 0`, warning + label `catalog-integrity-warning` (create-if-missing).
- External order id: looked up before the write; already sent by the key → `failed` + `DUPLICATE_EXTERNAL_ORDER_ID`, unless the key accepts several orders per id (D3).
- Optional client `createdAt` passed into `createOrder` at insert (Zod rejects values outside ±365 days).
- `customFields` → `CollectedCheckoutField` type `free`, `fieldId = api:{slug}` (≤ 50 keys, key ≤ 100).
- `posLabel` → lookup `posPaymentSubtypes.slug`; unknown → `POS_LABEL_UNKNOWN` warning.
- E-shop gates (`runtimeConfig.isBillingAddressMandatory`, `collectIPOnDeliverylessOrders`) still apply inside `createOrder` for the API channel → per-command `failed` with `DOMAIN_ERROR` (no special Face A bypass for those gates). Shipping-address requirement is skipped for `onLocation` (D11), separately from these gates.
- Channel: Face A uses dedicated `channel: 'api'` + **`skipAutoDiscounts: true`** (PoS-priced totals; no shop auto-discount rewrite).
- Payments: accept singular `payment` **or** `payments[]` (max 50; `payments` wins if both set). Mono path keeps `createOrder` + first payment row; multi creates a bare order then `addOrderPayment` per row (admin-style splits; remaining amount accounts for prior pending rows).
- Payment sync matching (on create):
  1. `externalPaymentId` when present on both sides (**strongly recommended on every payment** for integrators; max 200 chars — safe PoS retries / reorder / splits)
  2. else unused order payment with same `(amountMinor + currency + method)`
  3. else same index if still unused — only when payload has no externalPaymentId (legacy)
     Never apply two payload payments to the same order payment. Mono singular `payment` is treated as a one-element list.
- On create, `externalPaymentId` is persisted on the payment row when provided.
- Settle errors after the order row exists: domain failures from `onOrderPayment` / `onOrderPaymentFailed` / `addOrderPayment` / multi `ensureMultiPayments` during sync are caught per command → `created` + `PAYMENT_SYNC_FAILED` warning. Unexpected throws are isolated in `writeBatch` so other orders in the batch still return 200 + `results[]`.
- Zero-total paid: uses domain `free` / `addOrderPayment('free')` → `onOrderPayment` (webhooks/accounting), never a raw `$set status: paid`.

## Manual test examples

1. Health: GET {ORIGIN}/api/v1/health
2. Create key in admin Settings → API Keys
3. POST {ORIGIN}/api/v1/orders with the API secret and a valid batch JSON (HTTP 200 + `results[]`)
4. Revoke in admin Settings → API Keys
