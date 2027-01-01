import { collections } from '$lib/server/database';
import { runtimeConfig } from '$lib/server/runtime-config';
import {
	definePaymentProcessor,
	type CreatePaymentParams,
	type CreatePaymentResult,
	type CheckPaymentResult
} from '$lib/server/sdk/pp';
import type { Currency } from '$lib/types/Currency';
import type { Order } from '$lib/types/Order';
import { randomInt } from 'node:crypto';
import { z } from 'zod';
import declaration from './declaration';

/**
 * Nano (XNO) paid straight to the shop's own address. Docs read 2026-12-29:
 * https://docs.nano.org/commands/rpc-protocol/ and
 * https://docs.nano.org/integration-guides/the-basics/#uri-and-qr-code-standards
 *
 * No processor, no account, no key: the shop only watches its address on a Nano node. A Nano
 * transfer carries no memo, so each payment asks for its own exact amount: the price in XNO
 * rounded up to 0.001, plus a tag of 0.000001..0.000999 XNO that no other recent Nano payment
 * uses. Six decimals can be typed by hand or sent from an exchange, not only scanned. The
 * payment's `address` is the `nano:` URI with that amount, which the QR code encodes.
 */

export const NANO_DEFAULT_RPC = 'https://rainstorm.city/api';
const RATE_URLS = [
	'https://latest.currency-api.pages.dev/v1/currencies',
	'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies'
];
/** Open amounts are kept apart for this long, so a late payment can never match two orders. */
const UNIQUE_FOR_MS = 7 * 24 * 60 * 60 * 1000;
/** A node's clock may differ from ours by this much. */
const CLOCK_SKEW_SECONDS = 120;
const ADDRESS = /^(?:nano|xrb)_([13][13456789abcdefghijkmnopqrstuwxyz]{59})$/;

export function normalizeNanoAddress(value: string): string | null {
	const m = ADDRESS.exec(value.trim());
	return m ? `nano_${m[1]}` : null;
}

/** XNO rounded up to 0.001 plus the tag in millionths, as a raw string (1 XNO = 10^30 raw). */
export function nanoQuoteRaw(xno: number, tag: number): string {
	if (!Number.isInteger(tag) || tag < 1 || tag > 999) {
		throw new Error('Nano amount tag out of range');
	}
	const milli = Math.max(1, Math.ceil(Number((xno * 1000).toFixed(6))));
	return (BigInt(milli) * 1000n + BigInt(tag)).toString() + '0'.repeat(24);
}

export function nanoRawToXno(raw: string): string {
	const padded = raw.replace(/^0+/, '').padStart(31, '0');
	const fraction = padded.slice(-30).replace(/0+$/, '');
	return padded.slice(0, -30) + (fraction ? `.${fraction}` : '');
}

export const nanoUri = (address: string, raw: string) => `nano:${address}?amount=${raw}`;

export function parseNanoUri(uri: string): { address: string; raw: string } | null {
	const m = /^nano:([a-z0-9_]+)\?amount=(\d{1,39})$/.exec(uri);
	const address = m && normalizeNanoAddress(m[1]);
	return address && m ? { address, raw: m[2] } : null;
}

const config = () => runtimeConfig.nano;
const rpcUrl = () => config().rpcUrl || NANO_DEFAULT_RPC;

/** One node call; throws on a transport or node error, which means "unknown", never "unpaid". */
export async function nanoRpc<T>(action: string, params: Record<string, unknown>): Promise<T> {
	const res = await fetch(rpcUrl(), {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ action, ...params }),
		redirect: 'error',
		signal: AbortSignal.timeout(15_000)
	});
	if (!res.ok) {
		throw new Error(`Nano node answered ${res.status} to ${action}`);
	}
	const json = (await res.json()) as T & { error?: string };
	if (typeof json?.error === 'string') {
		// An address that was never opened has no history yet; its first payments are still receivable.
		if (action === 'account_history' && json.error === 'Account not found') {
			return { history: [] } as T;
		}
		throw new Error(`Nano node: ${json.error}`);
	}
	return json;
}

/** XNO per one unit of `currency`, from the fawazahmed0 currency-api (two mirrors). */
export async function nanoRate(currency: Currency): Promise<number> {
	// The feed has bitcoin but not satoshis.
	const [code, factor] = currency === 'SAT' ? ['btc', 1e-8] : [currency.toLowerCase(), 1];
	for (const base of RATE_URLS) {
		try {
			const res = await fetch(`${base}/${code}.min.json`, { signal: AbortSignal.timeout(10_000) });
			if (!res.ok) {
				continue;
			}
			const json = (await res.json()) as Record<string, Record<string, number>>;
			const rate = Number(json?.[code]?.xno);
			if (Number.isFinite(rate) && rate > 0) {
				return rate * factor;
			}
		} catch {
			// try the next mirror
		}
	}
	throw new Error(`No XNO rate for ${currency}`);
}

interface BlockInfo {
	amount?: string;
	confirmed?: string;
	subtype?: string;
	local_timestamp?: string;
	contents?: { link_as_account?: string };
}

/** The hash of a confirmed send of exactly `raw` to `address` made at or after `notBefore`, or null. */
export async function findNanoPayment(
	address: string,
	raw: string,
	notBefore: number
): Promise<string | null> {
	const candidates = new Set<string>();
	const receivable = await nanoRpc<{ blocks?: Record<string, { amount?: string }> | '' }>(
		'receivable',
		{ account: address, threshold: raw, source: 'true', count: '200' }
	);
	for (const [hash, info] of Object.entries(receivable.blocks || {})) {
		if (info?.amount === raw) {
			candidates.add(hash.toUpperCase());
		}
	}
	const history = await nanoRpc<{
		history?: { type?: string; subtype?: string; amount?: string; link?: string }[] | '';
	}>('account_history', { account: address, count: '200', raw: 'true' });
	for (const entry of history.history || []) {
		const type = entry.subtype ?? entry.type;
		if ((type === 'receive' || type === 'open') && entry.amount === raw && entry.link) {
			// `link` is the send block this receive pocketed.
			candidates.add(entry.link.toUpperCase());
		}
	}
	const hashes = [...candidates].filter((hash) => /^[0-9A-F]{64}$/.test(hash));
	if (!hashes.length) {
		return null;
	}
	const info = await nanoRpc<{ blocks?: Record<string, BlockInfo> }>('blocks_info', {
		hashes,
		json_block: 'true',
		include_not_found: 'true'
	});
	return (
		hashes.find((hash) => {
			const block = info.blocks?.[hash];
			return (
				block?.confirmed === 'true' &&
				block.subtype === 'send' &&
				block.amount === raw &&
				normalizeNanoAddress(block.contents?.link_as_account ?? '') === address &&
				Number(block.local_timestamp ?? 0) >= notBefore
			);
		}) ?? null
	);
}

/** Amounts of the Nano payments still open or recently made, so a new one never repeats them. */
async function usedRaws(): Promise<Set<string>> {
	const since = new Date(Date.now() - UNIQUE_FOR_MS);
	const orders = await collections.orders
		.find(
			{ payments: { $elemMatch: { processor: 'nano', createdAt: { $gte: since } } } },
			{ projection: { 'payments.processor': 1, 'payments.address': 1 } }
		)
		.toArray();
	return new Set(
		orders.flatMap((order) =>
			order.payments
				.filter((payment) => payment.processor === 'nano' && payment.address)
				.map((payment) => parseNanoUri(payment.address ?? '')?.raw)
				.filter((raw): raw is string => !!raw)
		)
	);
}

export default definePaymentProcessor(declaration, {
	presentation: {
		kind: 'qr',
		// Any Nano wallet opens the URI with the account and the exact amount filled in.
		qrLink: (payment) => payment.address ?? ''
	},

	configSchema: z.object({
		address: z
			.string()
			.trim()
			.refine((value) => normalizeNanoAddress(value) !== null, 'Not a Nano address (nano_…)'),
		rpcUrl: z
			.string()
			.trim()
			.default('')
			.refine((value) => value === '' || /^https?:\/\/\S+$/.test(value), 'Not a URL')
			.transform((value) => value.replace(/\/+$/, ''))
	}),

	isEnabled: () => normalizeNanoAddress(config().address ?? '') !== null,

	settlementCurrency: (): Currency => runtimeConfig.mainCurrency,

	async createPayment(params: CreatePaymentParams): Promise<CreatePaymentResult> {
		const address = normalizeNanoAddress(config().address ?? '');
		if (!address) {
			throw new Error('Nano address is not set');
		}
		const xno = params.toPay.amount * (await nanoRate(params.toPay.currency));
		const used = await usedRaws();
		const tags = Array.from({ length: 999 }, (_, i) => i + 1);
		// Shuffled, so the amount says nothing about how many payments are open.
		for (let i = tags.length - 1; i > 0; i--) {
			const j = randomInt(i + 1);
			[tags[i], tags[j]] = [tags[j], tags[i]];
		}
		const tag = tags.find((t) => !used.has(nanoQuoteRaw(xno, t)));
		if (tag === undefined) {
			throw new Error('Too many Nano payments of this amount are open; try again later');
		}
		return { address: nanoUri(address, nanoQuoteRaw(xno, tag)), processor: 'nano' };
	},

	async checkPayment(payment: Order['payments'][number]): Promise<CheckPaymentResult> {
		const quote = parseNanoUri(payment.address ?? '');
		if (!quote) {
			throw new Error('Missing Nano URI on nano payment');
		}
		const notBefore =
			Math.floor((payment.createdAt ?? new Date(0)).getTime() / 1000) - CLOCK_SKEW_SECONDS;
		const hash = await findNanoPayment(quote.address, quote.raw, notBefore);
		if (hash) {
			return {
				status: 'paid',
				// The exact amount was asked for in XNO; what it stands for is the price.
				received: payment.price,
				transactions: [
					{
						id: hash,
						amount: payment.price.amount,
						currency: payment.price.currency,
						reference: hash
					}
				]
			};
		}
		if (payment.expiresAt && payment.expiresAt < new Date()) {
			return { status: 'expired' };
		}
		return { status: 'pending', state: {} };
	}
});
