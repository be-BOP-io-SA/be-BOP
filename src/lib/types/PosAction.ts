/**
 * What an operator may do on a paired terminal, granted by role: arm-pos rights go by action, not
 * by address, since a terminal's screens are not the back office.
 */
export const POS_ACTIONS = [
	'charge',
	'refund',
	'cancel',
	'tillDown',
	'attachRef',
	'xReport',
	'zReport',
	/** Read the Z tickets of the till sessions already closed. */
	'zHistory',
	'unlock'
] as const;
export type PosAction = (typeof POS_ACTIONS)[number];

/** The one badge of an operator: a new one replaces it, and the card that held it stops working. */
export interface PosBadge {
	/** SHA-256 of the identifier written on the badge; the identifier itself is never stored. */
	hash: string;
	/** The start of the identifier, to recognize the badge. */
	prefix: string;
	createdAt: Date;
	suspendedAt?: Date;
}
