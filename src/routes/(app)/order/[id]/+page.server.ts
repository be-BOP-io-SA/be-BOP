import { collections } from '$lib/server/database';
import { UrlDependency } from '$lib/types/UrlDependency';
import { error, redirect } from '@sveltejs/kit';
import { fetchOrderForUser } from './fetchOrderForUser.js';
import { getPublicS3DownloadLink } from '$lib/server/s3.js';
import { uniqBy } from '$lib/utils/uniqBy.js';
import { cmsFromContent } from '$lib/server/cms.js';
import {
	anonymizeOrderData,
	conflictingTapToPayOrder,
	onOrderPaymentFailed
} from '$lib/server/orders';
import { userIdentifier, userQuery } from '$lib/server/user';
import { CUSTOMER_ROLE_ID } from '$lib/types/User.js';
import { runtimeConfig } from '$lib/server/runtime-config.js';
import { paymentMethods, restrictToProducts } from '$lib/server/payment-methods.js';
import { PAYMENT_RETURN_PARAM } from '$lib/types/Order.js';
import type { OrderLabel } from '$lib/types/OrderLabel.js';
import type { DigitalFile } from '$lib/types/DigitalFile.js';

export async function load({ params, depends, locals, url }) {
	depends(UrlDependency.Order);

	const order = await fetchOrderForUser(params.id, { userRoleId: locals.user?.roleId });

	// The order payload deliberately carries no storage details; fetch them here, where they stay
	// server-side and only a paid order gets a link built from them.
	const digitalFiles = await collections.digitalFiles
		.find({
			_id: {
				$in: uniqBy(
					order.items.flatMap((item) => item.digitalFiles),
					(file) => file._id
				).map((file) => file._id)
			}
		})
		.project<Pick<DigitalFile, '_id' | 'name' | 'storage'>>({ name: 1, storage: 1 })
		.toArray();
	const [cmsOrderTop, cmsOrderBottom] = await Promise.all([
		collections.cmsPages.findOne(
			{
				_id: 'order-top'
			},
			{
				projection: {
					content: { $ifNull: [`$translations.${locals.language}.content`, '$content'] },
					employeeContent: {
						$ifNull: [`$translations.${locals.language}.employeeContent`, '$employeeContent']
					},
					hasEmployeeContent: 1,
					title: { $ifNull: [`$translations.${locals.language}.title`, '$title'] },
					shortDescription: {
						$ifNull: [`$translations.${locals.language}.shortDescription`, '$shortDescription']
					},
					fullScreen: 1,
					maintenanceDisplay: 1,
					displayRawContent: 1
				}
			}
		),
		collections.cmsPages.findOne(
			{
				_id: 'order-bottom'
			},
			{
				projection: {
					content: { $ifNull: [`$translations.${locals.language}.content`, '$content'] },
					employeeContent: {
						$ifNull: [`$translations.${locals.language}.employeeContent`, '$employeeContent']
					},
					hasEmployeeContent: 1,
					title: { $ifNull: [`$translations.${locals.language}.title`, '$title'] },
					shortDescription: {
						$ifNull: [`$translations.${locals.language}.shortDescription`, '$shortDescription']
					},
					fullScreen: 1,
					maintenanceDisplay: 1,
					displayRawContent: 1
				}
			}
		)
	]);
	const methods = restrictToProducts(
		paymentMethods({ hasPosOptions: locals.user?.hasPosOptions }).filter(
			(method) => method !== 'free'
		),
		order.items.map((item) => item.product)
	);
	let labels: OrderLabel[] = [];
	if (locals.user?.roleId && locals.user.roleId !== CUSTOMER_ROLE_ID) {
		labels = await collections.labels.find({}).toArray();
	}
	const forceContentVersion =
		locals.user?.roleId !== undefined && locals.user?.roleId !== CUSTOMER_ROLE_ID
			? 'employee'
			: undefined;
	const tapToPay = {
		configured: !!runtimeConfig.posTapToPay.processor,
		inUseByOtherOrder: !!(await conflictingTapToPayOrder(order._id))
	};

	const posSubtypes = (
		await collections.posPaymentSubtypes.find({}).sort({ sortOrder: 1 }).toArray()
	).map((subtype) => ({
		slug: subtype.slug,
		name: subtype.name,
		description: subtype.description,
		paymentDetailRequired: subtype.paymentDetailRequired
	}));

	const returnTo = url.searchParams.get('returnTo');
	const posMode = locals.user?.hasPosOptions && returnTo?.startsWith('/pos/touch');

	return {
		order,
		splitMode: order.splitMode,
		paymentMethods: methods,
		tapToPay,
		posSubtypes,
		posMode: posMode,
		hasPosOptions: locals.user?.hasPosOptions,
		digitalFiles: await Promise.all(
			digitalFiles.map(async (file) => ({
				name: file.name,
				size: file.storage.size,
				link: order.status === 'paid' ? await getPublicS3DownloadLink(file.storage.key) : undefined
			}))
		),
		...(cmsOrderTop && {
			cmsOrderTop,
			cmsOrderTopData: await cmsFromContent(
				{
					desktopContent: cmsOrderTop.content,
					employeeContent:
						(cmsOrderTop.hasEmployeeContent && cmsOrderTop.employeeContent) || undefined,
					forceContentVersion,
					forceUnsanitizedContent: cmsOrderTop.displayRawContent
				},
				locals
			)
		}),
		...(cmsOrderBottom && {
			cmsOrderBottom,
			cmsOrderBottomData: await cmsFromContent(
				{
					desktopContent: cmsOrderBottom.content,
					employeeContent:
						(cmsOrderBottom.hasEmployeeContent && cmsOrderBottom.employeeContent) || undefined,
					forceContentVersion,
					forceUnsanitizedContent: cmsOrderBottom.displayRawContent
				},
				locals
			)
		}),
		overwriteCreditCardSvgColor: runtimeConfig.overwriteCreditCardSvgColor,
		hideCreditCardQrCode: runtimeConfig.hideCreditCardQrCode,
		labels,
		returnTo: returnTo ?? undefined,
		paymentReturn: url.searchParams.get(PAYMENT_RETURN_PARAM) ?? undefined,
		allowManualCleanup: runtimeConfig.dataCleanup.allowUserManualCleanup,
		canCleanPersonalData:
			runtimeConfig.dataCleanup.allowUserManualCleanup && !!(locals.email || locals.npub)
	};
}

export const actions = {
	cancel: async function ({ params, request }) {
		let order = await collections.orders.findOne({ _id: params.id, status: 'pending' });

		if (order) {
			if (order.payments.some((payment) => payment.status === 'paid')) {
				throw error(400, 'This order has already been partly paid');
			}
			// Through the payment path, so booking slots and free-product units are released too.
			for (const { _id } of order.payments.filter(
				(payment) => payment.status === 'pending' || payment.status === 'failed'
			)) {
				const payment = order.payments.find((p) => p._id.equals(_id));
				if (payment) {
					order = await onOrderPaymentFailed(order, payment, 'canceled');
				}
			}
			if (!order.payments.length) {
				await collections.orders.updateOne(
					{ _id: order._id, status: 'pending' },
					{ $set: { status: 'canceled', updatedAt: new Date() } }
				);
			}
		}

		throw redirect(303, request.headers.get('referer') || '/');
	},
	cleanPersonalData: async function ({ params, locals }) {
		if (!runtimeConfig.dataCleanup.allowUserManualCleanup) {
			throw error(403, 'Data cleanup is not enabled');
		}

		const order = await collections.orders.findOne({
			_id: params.id,
			...userQuery(userIdentifier(locals)),
			dataAnonymized: { $ne: true }
		});
		if (!order) {
			throw error(404, 'Order not found or already cleaned');
		}

		const cleaned = await anonymizeOrderData(order._id);
		return { success: cleaned };
	}
};
