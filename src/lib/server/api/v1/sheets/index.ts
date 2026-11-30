import {
	catalogListSchema,
	catalogPicture,
	catalogProduct,
	catalogProductResponseSchema,
	getCatalogProductPictureSheet,
	getCatalogProductPictureSizeSheet,
	getCatalogProductSheet,
	listCatalogProductsSheet
} from './catalog';
import { contractSheet } from './contract';
import {
	listOrdersSheet,
	listPaidOrdersSheet,
	orderNoteSpec,
	orderSpec,
	ordersPageSchema,
	paidOrderItemSpec,
	paidOrderSpec,
	paidOrdersPageSchema,
	streamOrdersSheet,
	streamOrderUpdatesSheet,
	streamPaidOrdersSheet
} from './orders';
import { docsPageSheet } from './docsPage';
import { healthSheet } from './health';
import {
	getPosCatalogSheet,
	listPaidPosOrdersSheet,
	posCatalogProductSpec,
	posCatalogTagSchema,
	posImageDataSpec,
	posPaidOrderEventSpec,
	posPriceSpec,
	posSaleItemSpec,
	posSaleSpec,
	posSalesResponseSchema,
	pushPosSalesSheet,
	streamPaidPosOrdersSheet
} from './pos';
import {
	authorizePosOperatorSheet,
	createPosConnectionTokenSheet,
	listPosOperatorsSheet,
	pingPosSheet
} from './posTerminal';
import {
	addOrderLabelSheet,
	addOrderNoteSheet,
	orderResultSchema,
	ordersWriteResponseSchema,
	postOrdersSheet,
	warningSchema
} from './ordersWrite';
import {
	amountMinorSchema,
	customPriceSchema,
	orderCommandSchema,
	orderItemSchema,
	ordersWriteRequestSchema,
	paymentSchema
} from '../schemas/orders-write';
import type { RouteSheet, SchemaSpec } from './routeSheet';
import { errorEnvelopeSchema } from './shared';

/** Every operation the API describes from its sheet, rather than in the document itself. */
export const routeSheets: RouteSheet[] = [
	healthSheet,
	contractSheet,
	docsPageSheet,
	listCatalogProductsSheet,
	getCatalogProductSheet,
	getCatalogProductPictureSheet,
	getCatalogProductPictureSizeSheet,
	listOrdersSheet,
	listPaidOrdersSheet,
	streamPaidOrdersSheet,
	streamOrdersSheet,
	streamOrderUpdatesSheet,
	postOrdersSheet,
	addOrderLabelSheet,
	addOrderNoteSheet,
	getPosCatalogSheet,
	streamPaidPosOrdersSheet,
	listPaidPosOrdersSheet,
	pushPosSalesSheet,
	pingPosSheet,
	listPosOperatorsSheet,
	authorizePosOperatorSheet,
	createPosConnectionTokenSheet
];

/** The schemas the document defines once, under the name the answers point at. */
export const sharedSchemas: Record<string, SchemaSpec> = {
	ErrorEnvelope: errorEnvelopeSchema,
	CatalogPicture: catalogPicture,
	CatalogProduct: catalogProduct,
	CatalogListResponse: catalogListSchema,
	CatalogProductResponse: catalogProductResponseSchema,
	OrderNote: orderNoteSpec,
	PaidOrderItem: paidOrderItemSpec,
	PaidOrder: paidOrderSpec,
	Order: orderSpec,
	PaidOrdersResponse: paidOrdersPageSchema,
	OrdersResponse: ordersPageSchema,
	AmountMinor: amountMinorSchema,
	CustomPrice: customPriceSchema,
	OrderItem: orderItemSchema,
	OrderPayment: paymentSchema,
	OrderWriteCommand: orderCommandSchema,
	OrderWriteRequest: ordersWriteRequestSchema,
	ApiV1Warning: warningSchema,
	OrderResult: orderResultSchema,
	OrdersWriteResponse: ordersWriteResponseSchema,
	PosPrice: posPriceSpec,
	PosImageData: posImageDataSpec,
	PosCatalogProduct: posCatalogProductSpec,
	PosCatalogTag: posCatalogTagSchema,
	PosPaidOrderEvent: posPaidOrderEventSpec,
	PosSaleItem: posSaleItemSpec,
	PosSale: posSaleSpec,
	PosSalesResponse: posSalesResponseSchema
};
