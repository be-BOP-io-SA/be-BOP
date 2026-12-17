import { ObjectId } from 'mongodb';
import type { Order } from './Order';
import type { Timestamps } from './Timestamps';

export interface CtiOrderNotification extends Timestamps {
	_id: ObjectId;
	orderId: Order['_id'];
	authenticationCode?: {
		value: string;
		expiresAt: Date;
	};
	receiptSentAt?: Date;
}
