import { error } from '@sveltejs/kit';
import qrcode from 'qrcode';
import { terminalKeyOf } from '$lib/server/api/pos-terminal';
import { collections } from '$lib/server/database';
import { getProcessor } from '$lib/server/sdk/pp';

/** The QR code the customer scans to pay, as the processor of the payment asks to present it. */
export async function GET(event) {
	const apiKey = await terminalKeyOf(event);
	if (!apiKey) {
		throw error(404, 'Payment not found');
	}
	const posPayment = await collections.posPayments.findOne({ _id: event.params.id });
	if (
		!posPayment ||
		!posPayment.device.apiKeyId.equals(apiKey._id) ||
		!posPayment.payment.address
	) {
		throw error(404, 'Payment not found');
	}
	const { payment } = posPayment;
	const presentation = payment.processor
		? getProcessor(payment.processor)?.presentation
		: undefined;
	const payload = presentation?.qrPayload?.(payment) ?? payment.address ?? '';
	// Three modules of white margin in dark mode, one otherwise: the page says which.
	const margin = event.url.searchParams.get('margin') === '3' ? 3 : 1;

	return new Response((await qrcode.toString(payload, { type: 'svg', margin })).trim(), {
		headers: { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' }
	});
}
