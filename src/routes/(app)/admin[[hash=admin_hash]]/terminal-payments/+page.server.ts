import { error } from '@sveltejs/kit';
import type { Filter } from 'mongodb';
import { z } from 'zod';
import { ALL_PAYMENT_METHODS } from '$lib/server/payment-methods';
import { ORDER_PAYMENT_STATUSES } from '$lib/types/Order';
import type { PosPayment } from '$lib/types/PosPayment';
import { typedInclude } from '$lib/utils/typedIncludes';
import { collections } from '$lib/server/database';
import { setExternalRef } from '$lib/server/pos-payments';
import { employeeFromLocals } from '$lib/server/accounting-log';

/** The payments taken on terminals, newest first, filtered by method and by status if asked. */
export async function load({ url }) {
	const onlyNoRef = url.searchParams.get('noRef') === '1';
	const method = url.searchParams.get('method') ?? '';
	const status = url.searchParams.get('status') ?? '';
	const filter: Filter<PosPayment> = {
		...(onlyNoRef && { noExternalRef: true }),
		...(typedInclude(ALL_PAYMENT_METHODS, method) && { 'payment.method': method }),
		...(typedInclude(ORDER_PAYMENT_STATUSES, status) && { 'payment.status': status })
	};
	// The methods the terminals have taken payments with: the only ones worth filtering on.
	const methods: string[] = await collections.posPayments.distinct('payment.method');
	const payments = await collections.posPayments
		.find(filter)
		.sort({ createdAt: -1 })
		.limit(200)
		.toArray();

	return {
		onlyNoRef,
		method,
		status,
		methods: methods.sort(),
		statuses: ORDER_PAYMENT_STATUSES,
		payments: payments.map((p) => ({
			_id: p._id,
			number: p.number,
			// The public receipt of the payment, the ticket the customer scans.
			receiptPath: `/pos-receipt/${p.receiptToken}`,
			createdAt: p.createdAt,
			amount: p.amount,
			tip: p.tip,
			method: p.payment.method,
			processor: p.payment.processor,
			status: p.payment.status,
			externalRef: p.externalRef,
			noExternalRef: !!p.noExternalRef,
			externalRefHistory: p.externalRefHistory ?? [],
			overpayment: p.overpayment,
			device: p.device.name
		}))
	};
}

export const actions = {
	async setRef({ request, locals }) {
		const parsed = z
			.object({ id: z.string(), ref: z.string().trim().min(1).max(100) })
			.safeParse(Object.fromEntries(await request.formData()));
		if (!parsed.success) {
			throw error(400, 'Invalid reference');
		}
		await setExternalRef(
			parsed.data.id,
			parsed.data.ref,
			locals.user?.login,
			employeeFromLocals(locals).employee
		);
	}
};
