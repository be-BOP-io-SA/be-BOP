import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildOpenApiDocument } from '../openapi';
import { documentFacts } from './documentFacts';

const DOCUMENT_REFERENCE = new URL('./openapi.reference.json', import.meta.url);
const SERVER = 'https://shop.example';

/**
 * What the document says today that the reference did not, and what the reference said that it no
 * longer does. Each line is a change somebody decided: nothing else may move.
 */
const ADDED: Array<RegExp | string> = [
	// The LNURL-withdraw the shop pays from its node, with its own tag and its own `withdraw:write`
	// right, which the list of rights the keys can be granted now names.
	/^paths\.\/api\/v1\/withdrawals\.post\./,
	/^tags\[5\]\./,
	/^components\.securitySchemes\.(BearerAuth|ApiKeyAuth)\.description = /,
	// Every error answer can now carry the code of a withdraw the node cannot pay.
	/\.error\.properties\.code\.enum\[\d+\] = "WITHDRAW_UNAVAILABLE"$/,
	// A read refuses a query parameter it cannot read with a 400; five of them did not say so.
	/^paths\.\/api\/v1\/(catalog\/products|catalog\/products\/\{id\}|catalog\/products\/\{id\}\/picture|orders\/paid|pos\/products)\.get\.responses\.400\./,
	// GET /api/v1/orders existed and was not described.
	/^paths\.\/api\/v1\/orders\.get\./,
	// The routes of a label and of a note ask for `orders:write`; the document named no right.
	/^paths\.\/api\/v1\/orders\/\{orderId\}\/(labels|notes)\.post\.security\[\d\]\.(BearerAuth|ApiKeyAuth)\[0\] = "orders:write"$/,
	/^paths\.\/api\/v1\/orders\/\{orderId\}\/(labels|notes)\.post\.responses\.403\./,
	// A catalog product always carries these fields; the document had them optional, the type that
	// builds the answer does not.
	// Writing an order: what the code checks across fields is now said where the field is, the amount
	// of a line may be negative as the code allows, customFields is a union either way, and the answer
	// of a label tells whether the label was created.
	/^paths\.\/api\/v1\/orders\.post\.requestBody\.content\.application\/json\.schema\.properties\.orders\.items\.properties\.(createdAt|payment|payments|customFields)\.description = /,
	/^paths\.\/api\/v1\/orders\.post\.requestBody\.content\.application\/json\.schema\.properties\.orders\.items\.properties\.customFields\.additionalProperties\.anyOf\[\d\]\.type = /,
	/^paths\.\/api\/v1\/orders\.post\.requestBody\.content\.application\/json\.schema\.properties\.orders\.items\.properties\.items\.items\.properties\.customPrice\.(description|properties\.amountMinor\.description) = /,
	/^paths\.\/api\/v1\/orders\/\{orderId\}\/labels\.post\.responses\.200\.content\.application\/json\.schema\.(properties\.labelCreated\.type = |required\[\d\] = )/,
	/^paths\.\/api\/v1\/orders\/\{orderId\}\/labels\.post\.responses\.200\.content\.application\/json\.example\.labelCreated = /,
	// The point-of-sale surface: an event carries the reference an API-written order was given and the
	// checkout fields collected; a sale pushed is refused beyond what the schema allows, which the
	// document now says (no other field, lengths, at most 500 lines, one currency); each outcome gives
	// the order id plainly; the names and values of the variation labels are always both there.
	/^paths\.\/api\/v1\/pos\/orders\.get\.responses\.200\.content\.application\/json\.schema\.properties\.orders\.items\.properties\.(externalOrderId|customFields)\./,
	/^paths\.\/api\/v1\/pos\/orders\/stream\.get\.responses\.200\.content\.text\/event-stream\.schema\.properties\.(externalOrderId|customFields)\./,
	/^paths\.\/api\/v1\/pos\/orders\.post\.requestBody\./,
	/^paths\.\/api\/v1\/pos\/orders\.post\.responses\.200\.content\.application\/json\.schema\.properties\.results\.items\.(properties\.orderId\.|required\[\d\] = )/,
	/^paths\.\/api\/v1\/pos\/products\.get\.responses\.200\.content\.application\/json\.schema\.properties\.products\.items\.properties\.variationLabels\.required\[[01]\] = /,
	// An order the API wrote carries the reference it was given, which the document did not say; the
	// paid date and the seller are always sent, the document had them optional.
	/^paths\.\/api\/v1\/orders\/paid\.get\.responses\.200\.content\.application\/json\.schema\.properties\.orders\.items\.(properties\.externalOrderId\.(description|type) = .*|required\[\d+\] = "(paidAt|seller)")$/,
	/^paths\.\/api\/v1\/catalog\/products(\/\{id\})?\.get\.responses\.200\.content\.application\/json\.schema\.properties\.(products\.items|product)\.(required\[\d+\] = "vatRate"|properties\.stock\.required\[0\] = "available"|properties\.variationLabels\.required\[[01]\] = "(names|values)")$/
];
const REMOVED: Array<RegExp | string> = [
	/^components\.securitySchemes\.(BearerAuth|ApiKeyAuth)\.description = /,
	/^paths\.\/api\/v1\/pos\/orders\.post\.responses\.200\.content\.application\/json\.schema\.properties\.results\.items\.required\[\d\] = /,
	/^paths\.\/api\/v1\/orders\.post\.requestBody\.content\.application\/json\.schema\.properties\.orders\.items\.properties\.(createdAt|payment|payments)\.description = /,
	/^paths\.\/api\/v1\/orders\.post\.requestBody\.content\.application\/json\.schema\.properties\.orders\.items\.properties\.customFields\.additionalProperties\.oneOf\[\d\]\.type = /,
	/^paths\.\/api\/v1\/orders\.post\.requestBody\.content\.application\/json\.schema\.properties\.orders\.items\.properties\.items\.items\.properties\.customPrice\.(description|properties\.amountMinor\.(description|minimum)) = /,
	/^paths\.\/api\/v1\/orders\/\{orderId\}\/labels\.post\.responses\.200\.content\.application\/json\.schema\.required\[\d\] = /,
	/^paths\.\/api\/v1\/orders\/\{orderId\}\/(labels|notes)\.post\.security\[\d\]\.(BearerAuth|ApiKeyAuth) = \[\]$/
];

const matches = (fact: string, allowed: Array<RegExp | string>) =>
	allowed.some((rule) => (typeof rule === 'string' ? rule === fact : rule.test(fact)));

describe('the API document', () => {
	it('says what the reference copy says, but for the changes listed here', () => {
		const current = documentFacts(buildOpenApiDocument({ serverUrl: SERVER }));
		if (process.env.UPDATE_API_REFERENCE === '1') {
			writeFileSync(
				DOCUMENT_REFERENCE,
				JSON.stringify(buildOpenApiDocument({ serverUrl: SERVER }), null, '\t') + '\n'
			);
		}
		const reference = documentFacts(JSON.parse(readFileSync(DOCUMENT_REFERENCE, 'utf-8')));
		const before = new Set(reference);
		const now = new Set(current);

		const added = current.filter((fact) => !before.has(fact) && !matches(fact, ADDED));
		const removed = reference.filter((fact) => !now.has(fact) && !matches(fact, REMOVED));

		expect({ added, removed }).toEqual({ added: [], removed: [] });
	});
});
