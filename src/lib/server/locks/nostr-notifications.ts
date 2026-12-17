import type { ChangeStream, ChangeStreamDocument } from 'mongodb';
import { Lock } from '../lock';
import { processClosed } from '../process';
import type { NostRNotification } from '$lib/types/NostRNotifications';
import {
	getNostrKeys,
	hexToNpub,
	isAuthenticEvent,
	isNostrConfigured,
	getNostrRelays,
	nostrToHex,
	zodNpub
} from '../nostr';
import { fromUnixTime, getUnixTime, max } from 'date-fns';
import { collections } from '../database';
import { RelayPool } from 'nostr-relaypool';
import { getEventHash, getSignature, nip04, type Event, Kind } from 'nostr-tools';
import { NOSTR_PROTOCOL_VERSION } from './handle-messages';
import { building } from '$app/environment';
import { rateLimit } from '../rateLimit';
import { sendPeriodicBeacon } from '../telemetry-helpers';
import { CHAT_MESSAGE_KIND, GIFT_WRAP_KIND, unwrapNip17Message } from '../nostr-gift-wrap';

const lock = new Lock('notifications.nostr');
const processingIds = new Set<string>();

let relayPool: RelayPool | null = null;
/** The relays the pool was opened on, to reopen it when Admin > Nostr changes them. */
let poolRelays: string[] = [];
/** NIP-04 direct messages, mentions, zaps, and NIP-17 direct messages in their gift wrap */
const listenedKinds = [Kind.EncryptedDirectMessage, Kind.Text, Kind.Zap, GIFT_WRAP_KIND as Kind];

export async function closeRelayPool() {
	// Detached first: a relay that never acknowledges the close must not keep the loop below from
	// reopening the pool, which is what republishes the DM relay list after a change of relays.
	const pool = relayPool;
	relayPool = null;
	poolRelays = [];
	if (!pool) {
		return;
	}
	try {
		await Promise.race([
			Promise.resolve(pool.close()).then(() => console.log('Closed Nostr Relay Pool')),
			new Promise((resolve) => setTimeout(resolve, 5_000))
		]);
	} catch (err) {
		console.error(err);
	}
}

async function maintainLock() {
	while (!processClosed) {
		try {
			await sendPeriodicBeacon();
		} catch (err) {
			console.error('Telemetry beacon error:', err);
		}

		if (!lock?.ownsLock || !isNostrConfigured()) {
			await closeRelayPool();
		} else if (!relayPool && isNostrConfigured()) {
			if (initRelayPool()) {
				processUnprocessedNotifications();
			}
		} else if (relayPool && !sameRelays(poolRelays, getNostrRelays())) {
			// Reopened on the next turn, on the relays now set.
			await closeRelayPool();
		}
		await new Promise((resolve) => setTimeout(resolve, 1000));
	}
}

let changeStream: ChangeStream<NostRNotification>;

function watch() {
	try {
		rateLimit('0.0.0.0', 'changeStream.nostr-notifications', 10, { minutes: 5 });
	} catch {
		console.error("Too many change streams errors for 'nostr-notifications', exiting");
		process.exit(1);
	}
	changeStream = collections.nostrNotifications.watch([{ $match: { operationType: 'insert' } }], {
		fullDocument: 'updateLookup'
	});
	changeStream.on('change', (ev) => handleChanges(ev).catch(console.error));
	changeStream.on('error', (err) => {
		console.error('nostr-notifications', err);
		changeStream.close().catch(console.error);
		watch();
	});
}

if (!building) {
	if (lock) {
		lock.onAcquire = async () => {
			await processUnprocessedNotifications();
		};
	}
	watch();
}

export async function processUnprocessedNotifications() {
	if (!isNostrConfigured()) {
		return;
	}

	const unprocessedNotifications = collections.nostrNotifications.find({
		processedAt: { $exists: false }
	});

	for await (const notification of unprocessedNotifications) {
		// One malformed notification must not keep the ones after it from being sent.
		await handleNostrNotification(notification).catch((err) =>
			console.error(`Nostr notification ${notification._id} failed`, err)
		);
	}
}

function sameRelays(a: string[], b: string[]): boolean {
	return a.length === b.length && a.every((relay) => b.includes(relay));
}

/**
 * NIP-17: a client sends a DM only to the relays its recipient lists in a kind 10050 event, and
 * sends nothing when there is none. Published each time the pool opens, so the list follows the
 * relays set in Admin > Nostr.
 */
function publishDmRelayList(pubkey: string, privKeyHex: string) {
	const event: Event = {
		id: '',
		content: '',
		created_at: getUnixTime(new Date()),
		pubkey,
		tags: poolRelays.map((relay) => ['relay', relay]),
		kind: 10050 as Kind,
		sig: ''
	};
	event.id = getEventHash(event);
	event.sig = getSignature(event, privKeyHex);
	relayPool?.publish(event, poolRelays);
}

function initRelayPool(): boolean {
	const { pubKeyHex: nostrPublicKeyHex, privKeyHex: nostrPrivateKeyHex } = getNostrKeys();
	if (relayPool) {
		return false;
	}

	poolRelays = [...getNostrRelays()];
	relayPool ||= new RelayPool(poolRelays, { autoReconnect: true });

	console.log('subscribe', nostrPublicKeyHex);
	relayPool.subscribe(
		[
			// Messages sent to us
			{
				kinds: listenedKinds,
				'#p': [nostrPublicKeyHex]
			}
		],
		poolRelays,
		async (event /*, isAfterEose, relayURL*/) => {
			// isAfterEose = live event
			try {
				if (!isAuthenticEvent(event)) {
					return;
				}
				if (!event.tags.some((tag) => tag[0] === 'p' && tag[1] === nostrPublicKeyHex)) {
					return;
				}
				if (!listenedKinds.includes(event.kind)) {
					return;
				}

				let received: {
					createdAt: Date;
					content: string;
					kind: Kind;
					tags: string[][];
					source: string;
				};
				if (event.kind === (GIFT_WRAP_KIND as Kind)) {
					// NIP-17 direct message: the gift wrap's own author and date are random
					const message = unwrapNip17Message(event, nostrPrivateKeyHex);
					if (!message) {
						return;
					}
					received = {
						createdAt: fromUnixTime(message.created_at),
						content: message.content,
						kind: CHAT_MESSAGE_KIND as Kind,
						tags: message.tags,
						source: hexToNpub(message.pubkey)
					};
				} else {
					received = {
						createdAt: fromUnixTime(event.created_at),
						content:
							event.kind === Kind.EncryptedDirectMessage
								? await nip04.decrypt(nostrPrivateKeyHex, event.pubkey, event.content)
								: event.content,
						kind: event.kind,
						tags: event.tags,
						source: hexToNpub(event.pubkey)
					};
				}

				await collections.nostrReceivedMessages.updateOne(
					{
						_id: event.id
					},
					{
						$setOnInsert: {
							...received,
							updatedAt: new Date()
						}
					},
					{
						upsert: true
					}
				);
			} catch (err) {
				console.error(err);
			}
		},
		undefined,
		undefined
	);
	publishDmRelayList(nostrPublicKeyHex, nostrPrivateKeyHex);

	return true;
}

async function handleChanges(change: ChangeStreamDocument<NostRNotification>): Promise<void> {
	if (!lock?.ownsLock || !('fullDocument' in change)) {
		return;
	}

	const fullDocument = change.fullDocument;

	if (!fullDocument) {
		return;
	}

	await handleNostrNotification(fullDocument);
}

async function handleNostrNotification(nostrNotification: NostRNotification): Promise<void> {
	if (!isNostrConfigured()) {
		return;
	}

	if (nostrNotification.processedAt || processingIds.has(nostrNotification._id.toHexString())) {
		return;
	}

	try {
		processingIds.add(nostrNotification._id.toHexString());

		const updatedNotification = await collections.nostrNotifications.findOne({
			_id: nostrNotification._id
		});

		if (!updatedNotification || updatedNotification.processedAt) {
			return;
		}

		nostrNotification = updatedNotification;
		const { pubKeyHex: nostrPublicKeyHex, privKeyHex: nostrPrivateKeyHex } = getNostrKeys();

		const event = await (async () => {
			const content = nostrNotification.content;

			if (nostrNotification.kind === Kind.Metadata) {
				return {
					id: '',
					content,
					created_at: getUnixTime(
						max([
							nostrNotification.minCreatedAt ?? nostrNotification.createdAt,
							nostrNotification.createdAt
						])
					),
					pubkey: nostrPublicKeyHex,
					tags: [],
					kind: Kind.Metadata,
					sig: ''
				} satisfies Event;
			}

			if (nostrNotification.kind === Kind.EncryptedDirectMessage) {
				const npub = nostrNotification.dest;

				if (!npub) {
					return;
				}

				// Stored before the address check was strict: no retry can ever encrypt to it.
				const dest = zodNpub().safeParse(npub);
				if (!dest.success) {
					const error = dest.error.issues[0].message;
					console.error(`Nostr notification ${nostrNotification._id} dropped: ${error}`);
					await collections.nostrNotifications.updateOne(
						{ _id: nostrNotification._id },
						{ $set: { error, processedAt: new Date(), updatedAt: new Date() } }
					);
					return;
				}

				const receiverPublicKeyHex = nostrToHex(npub);

				return {
					id: '',
					content: await nip04.encrypt(nostrPrivateKeyHex, receiverPublicKeyHex, content),
					created_at: getUnixTime(
						max([
							nostrNotification.minCreatedAt ?? nostrNotification.createdAt,
							nostrNotification.createdAt
						])
					),
					pubkey: nostrPublicKeyHex,
					tags: [
						['p', receiverPublicKeyHex],
						['bootikVersion', String(NOSTR_PROTOCOL_VERSION)]
					],
					kind: Kind.EncryptedDirectMessage,
					sig: ''
				} satisfies Event;
			}

			if (nostrNotification.kind === Kind.Zap) {
				const tags: string[][] = [
					['p', nostrNotification.receiverPubkey || ''],
					['P', nostrNotification.senderPubkey || ''],
					['bolt11', nostrNotification.bolt11 || ''],
					['preimage', nostrNotification.preimage || ''],
					['description', nostrNotification.zapRequest || '']
				];

				if (nostrNotification.eventId) {
					tags.push(['e', nostrNotification.eventId]);
				}

				return {
					id: '',
					content: nostrNotification.content, // Empty for public zaps
					created_at: getUnixTime(new Date()),
					pubkey: nostrPublicKeyHex,
					tags,
					kind: Kind.Zap,
					sig: ''
				} satisfies Event;
			}
		})();

		if (!event) {
			return;
		}

		event.id = getEventHash(event);
		event.sig = getSignature(event, nostrPrivateKeyHex);

		initRelayPool();
		relayPool?.publish(event, poolRelays);

		await collections.nostrNotifications.updateOne(
			{ _id: nostrNotification._id },
			{
				$set: {
					processedAt: new Date(),
					updatedAt: new Date()
				}
			}
		);
	} finally {
		processingIds.delete(nostrNotification._id.toHexString());
	}
}

maintainLock().catch(console.error);

process.on('unhandledRejection', () => {
	// Happens because nostr-relaypool doesn't handle websocket upgrade errors for example
});
