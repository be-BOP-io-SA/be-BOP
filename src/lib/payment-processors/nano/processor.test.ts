import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ObjectId } from 'mongodb';
import PPNano, { nanoQuoteRaw, nanoRawToXno, nanoUri, parseNanoUri } from './processor.server';
import { runtimeConfig } from '$lib/server/runtime-config';
import { collections } from '$lib/server/database';
import { cleanDb } from '$lib/server/test-utils';
import type { Order } from '$lib/types/Order';

const SHOP = 'nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3';
const OTHER = 'nano_1111111111111111111111111111111111111111111111111111hifc8npp';
const HASH = '991CF190094C00F0B68E2E5F75F6BEE95A2E0BD93CEAA4A6734DB9F19B728948';

type Answer = (action: string) => unknown;

/** A Nano node and the rate feed: 1 unit of the shop's currency buys 4.7 XNO. */
function stubNode(answer: Answer) {
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string, init?: RequestInit) => {
			const body = String(url).includes('/currencies/')
				? { [String(url).split('/').pop()!.split('.')[0]]: { xno: 4.7 } }
				: answer((JSON.parse(String(init?.body)) as { action: string }).action);
			return new Response(JSON.stringify(body), { status: 200 });
		})
	);
}

function payment(raw: string, over: Partial<Order['payments'][number]> = {}) {
	return {
		address: nanoUri(SHOP, raw),
		price: { amount: 10, currency: 'CHF' },
		createdAt: new Date(),
		expiresAt: new Date(Date.now() + 15 * 60_000),
		...over
	} as unknown as Order['payments'][number];
}

describe('Nano amounts', () => {
	it('rounds up to 0.001 XNO and adds a tag in millionths', () => {
		expect(nanoQuoteRaw(1.2345674, 42)).toBe('1235042' + '0'.repeat(24));
		expect(nanoRawToXno(nanoQuoteRaw(28.5, 100))).toBe('28.5001');
		expect(nanoRawToXno(nanoQuoteRaw(0, 1))).toBe('0.001001');
		expect(nanoRawToXno(nanoQuoteRaw(0.1 + 0.2, 1))).toBe('0.300001');
		expect(() => nanoQuoteRaw(1, 1000)).toThrow();
	});

	it('reads back the URI it writes, and nothing else', () => {
		expect(parseNanoUri(nanoUri(SHOP, '1000'))).toEqual({ address: SHOP, raw: '1000' });
		expect(parseNanoUri('bitcoin:bc1q?amount=1')).toBeNull();
	});
});

describe('PPNano', () => {
	const saved = runtimeConfig.nano;

	beforeEach(async () => {
		await cleanDb();
		runtimeConfig.nano = { address: SHOP, rpcUrl: '' };
	});

	afterEach(() => {
		runtimeConfig.nano = saved;
		vi.unstubAllGlobals();
	});

	it('is enabled only with a valid Nano address', () => {
		expect(PPNano.isEnabled()).toBe(true);
		runtimeConfig.nano = { address: 'nano_123', rpcUrl: '' };
		expect(PPNano.isEnabled()).toBe(false);
	});

	it('asks for the price in XNO as a nano: URI with six decimals at most', async () => {
		stubNode(() => ({}));
		const res = await PPNano.createPayment({
			orderId: 'o',
			orderNumber: 1,
			paymentId: 'p',
			toPay: { amount: 10, currency: 'CHF' }
		});
		const quote = parseNanoUri(res.address ?? '');
		expect(res.processor).toBe('nano');
		expect(quote?.address).toBe(SHOP);
		expect(nanoRawToXno(quote?.raw ?? '')).toMatch(/^47\.\d{1,6}$/);
	});

	it('never repeats the amount of another recent Nano payment', async () => {
		stubNode(() => ({}));
		const taken = Array.from({ length: 999 }, (_, i) => i + 1)
			.filter((tag) => tag !== 500)
			.map((tag) => ({
				_id: new ObjectId(),
				processor: 'nano',
				address: nanoUri(SHOP, nanoQuoteRaw(47, tag)),
				createdAt: new Date()
			}));
		await collections.orders.insertOne({ _id: 'taken', payments: taken } as never);
		const params = {
			orderId: 'o',
			orderNumber: 1,
			paymentId: 'p',
			toPay: { amount: 10, currency: 'CHF' as const }
		};
		const res = await PPNano.createPayment(params);
		expect(parseNanoUri(res.address ?? '')?.raw).toBe(nanoQuoteRaw(47, 500));

		await collections.orders.updateOne(
			{ _id: 'taken' } as never,
			{
				$push: {
					payments: {
						_id: new ObjectId(),
						processor: 'nano',
						address: res.address,
						createdAt: new Date()
					}
				}
			} as never
		);
		await expect(PPNano.createPayment(params)).rejects.toThrow('Too many Nano payments');
	});

	describe('checkPayment', () => {
		const raw = nanoQuoteRaw(47, 7);
		const block = (over: Record<string, unknown> = {}) => ({
			amount: raw,
			confirmed: 'true',
			subtype: 'send',
			local_timestamp: String(Math.floor(Date.now() / 1000)),
			contents: { link_as_account: SHOP },
			...over
		});
		const node =
			(over: Record<string, unknown> = {}, received = false): Answer =>
			(action) =>
				action === 'receivable'
					? { blocks: received ? '' : { [HASH]: { amount: raw } } }
					: action === 'account_history'
					? { history: received ? [{ type: 'receive', amount: raw, link: HASH }] : [] }
					: { blocks: { [HASH]: block(over) } };

		it('is paid by a confirmed send of exactly the amount, waiting to be received', async () => {
			stubNode(node());
			const res = await PPNano.checkPayment(payment(raw));
			expect(res).toMatchObject({
				status: 'paid',
				received: { amount: 10, currency: 'CHF' },
				transactions: [{ id: HASH, reference: HASH }]
			});
		});

		it('is paid by a send the wallet already received', async () => {
			stubNode(node({}, true));
			expect((await PPNano.checkPayment(payment(raw))).status).toBe('paid');
		});

		it.each([
			['unconfirmed', { confirmed: 'false' }],
			['of another amount', { amount: '1' }],
			['made before the payment', { local_timestamp: '1000' }],
			['to another address', { contents: { link_as_account: OTHER } }],
			['that is not a send', { subtype: 'receive' }]
		])('is not paid by a block %s', async (_name, over) => {
			stubNode(node(over));
			expect((await PPNano.checkPayment(payment(raw))).status).toBe('pending');
		});

		it('stays pending on an address that was never opened, then expires', async () => {
			stubNode((action) =>
				action === 'receivable' ? { blocks: '' } : { error: 'Account not found' }
			);
			expect((await PPNano.checkPayment(payment(raw))).status).toBe('pending');
			expect(
				(await PPNano.checkPayment(payment(raw, { expiresAt: new Date(Date.now() - 1000) }))).status
			).toBe('expired');
		});

		it('throws on a node error rather than calling the payment unpaid', async () => {
			stubNode(() => ({ error: 'Unable to parse JSON' }));
			await expect(PPNano.checkPayment(payment(raw))).rejects.toThrow('Nano node');
		});
	});
});
