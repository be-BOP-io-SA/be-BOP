import { createDecipheriv, createECDH, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * NIP-44 version 2 decryption, as used by NIP-17 direct messages.
 *
 * Written on node:crypto alone because the nostr-tools version in use predates NIP-44 v2.
 * Spec: https://github.com/nostr-protocol/nips/blob/master/44.md
 */

const MIN_PAYLOAD_SIZE = 99;
const MAX_PAYLOAD_SIZE = 65603;

/** HKDF-extract of the ECDH shared x coordinate, with "nip44-v2" as salt. */
export function nip44ConversationKey(privKeyHex: string, pubKeyHex: string): Buffer {
	const ecdh = createECDH('secp256k1');
	ecdh.setPrivateKey(Buffer.from(privKeyHex, 'hex'));
	const sharedX = ecdh.computeSecret(Buffer.from('02' + pubKeyHex, 'hex'));
	return createHmac('sha256', 'nip44-v2').update(sharedX).digest();
}

function hkdfExpand(prk: Buffer, info: Buffer, length: number): Buffer {
	const blocks: Buffer[] = [];
	let previous: Buffer = Buffer.alloc(0);
	for (let i = 1, size = 0; size < length; i++) {
		const hmac = createHmac('sha256', prk);
		hmac.update(Buffer.concat([previous, info, Buffer.from([i])]));
		previous = hmac.digest();
		blocks.push(previous);
		size += previous.length;
	}
	return Buffer.concat(blocks).subarray(0, length);
}

function paddedLength(unpaddedLength: number): number {
	if (unpaddedLength <= 32) {
		return 32;
	}
	const nextPower = 1 << (Math.floor(Math.log2(unpaddedLength - 1)) + 1);
	const chunk = nextPower <= 256 ? 32 : nextPower / 8;
	return chunk * (Math.floor((unpaddedLength - 1) / chunk) + 1);
}

export function nip44DecryptWithConversationKey(conversationKey: Buffer, payload: string): string {
	if (!payload || payload[0] === '#') {
		throw new Error('NIP-44: unknown encryption version');
	}
	const data = Buffer.from(payload, 'base64');
	if (data.length < MIN_PAYLOAD_SIZE || data.length > MAX_PAYLOAD_SIZE) {
		throw new Error('NIP-44: invalid payload size');
	}
	if (data[0] !== 2) {
		throw new Error(`NIP-44: unknown encryption version ${data[0]}`);
	}
	const nonce = data.subarray(1, 33);
	const ciphertext = data.subarray(33, data.length - 32);
	const mac = data.subarray(data.length - 32);

	const keys = hkdfExpand(conversationKey, nonce, 76);
	const chachaKey = keys.subarray(0, 32);
	const chachaNonce = keys.subarray(32, 44);
	const hmacKey = keys.subarray(44, 76);

	const expectedMac = createHmac('sha256', hmacKey).update(nonce).update(ciphertext).digest();
	if (!timingSafeEqual(mac, expectedMac)) {
		throw new Error('NIP-44: invalid MAC');
	}

	// OpenSSL's ChaCha20 takes a 16-byte IV: a 4-byte little-endian counter, then the 12-byte nonce
	const decipher = createDecipheriv(
		'chacha20',
		chachaKey,
		Buffer.concat([Buffer.alloc(4), chachaNonce])
	);
	const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

	const length = padded.readUInt16BE(0);
	if (length < 1 || padded.length !== 2 + paddedLength(length)) {
		throw new Error('NIP-44: invalid padding');
	}
	return padded.subarray(2, 2 + length).toString('utf8');
}

export function nip44Decrypt(privKeyHex: string, pubKeyHex: string, payload: string): string {
	return nip44DecryptWithConversationKey(nip44ConversationKey(privKeyHex, pubKeyHex), payload);
}
