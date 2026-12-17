import type { Event } from 'nostr-tools';
import { nip44Decrypt } from './nip44';
import { isAuthenticEvent } from './nostr';

/** NIP-59 gift wrap, the envelope of NIP-17 direct messages */
export const GIFT_WRAP_KIND = 1059;
/** NIP-59 seal, signed by the real sender, inside the gift wrap */
const SEAL_KIND = 13;
/** NIP-17 chat message, unsigned, inside the seal */
export const CHAT_MESSAGE_KIND = 14;

export interface Nip17Message {
	/** Hex public key of the sender */
	pubkey: string;
	content: string;
	tags: string[][];
	created_at: number;
}

/**
 * Opens a NIP-17 direct message addressed to us. Returns null when the envelope is not a chat
 * message, or when its sender cannot be authenticated.
 */
export function unwrapNip17Message(giftWrap: Event, privKeyHex: string): Nip17Message | null {
	if ((giftWrap.kind as number) !== GIFT_WRAP_KIND) {
		return null;
	}
	const seal = JSON.parse(nip44Decrypt(privKeyHex, giftWrap.pubkey, giftWrap.content)) as Event;
	if ((seal?.kind as number) !== SEAL_KIND || !isAuthenticEvent(seal)) {
		return null;
	}
	const rumor = JSON.parse(nip44Decrypt(privKeyHex, seal.pubkey, seal.content));
	if (
		rumor?.kind !== CHAT_MESSAGE_KIND ||
		// The seal's signature is what proves the sender: the message must be theirs
		rumor.pubkey !== seal.pubkey ||
		typeof rumor.content !== 'string' ||
		typeof rumor.created_at !== 'number' ||
		!Array.isArray(rumor.tags)
	) {
		return null;
	}
	return {
		pubkey: seal.pubkey,
		content: rumor.content,
		tags: rumor.tags,
		created_at: rumor.created_at
	};
}
