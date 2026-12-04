import { afterEach, describe, expect, it } from 'vitest';
import { ObjectId } from 'mongodb';
import { cleanDb } from './test-utils';
import { collections } from './database';
import { migrations } from './migrations';
import { runtimeConfig } from './runtime-config';
import {
	findConsentRecord,
	recordConsentChoice,
	saveFirstConsent,
	saveSignedInConsent,
	signedInConsentAddress
} from './consentOptins';
import { CONSENT_OPTIN_FIELD } from '$lib/types/ConsentOptin';

const EMAIL = { kind: 'email', address: 'paul@example.com' } as const;
const NPUB = { kind: 'npub', address: 'npub1paul' } as const;
const DISPLAYED = ['x', 'y'];

async function insertRecord(fields: { email?: string; npub?: string; optinIds: string[] }) {
	await collections.consentRecords.insertOne({
		_id: new ObjectId(),
		...fields,
		createdAt: new Date(),
		updatedAt: new Date()
	});
}

describe('consent opt-ins', () => {
	describe('visitor who is not signed in, at checkout', () => {
		it('records the choice of an address that has none yet', async () => {
			await cleanDb();

			await saveFirstConsent({ address: EMAIL, displayedIds: DISPLAYED, acceptedIds: ['x'] });

			expect((await findConsentRecord(EMAIL))?.optinIds).toEqual(['x']);
		});

		it('records nothing when no opt-in is ticked', async () => {
			await cleanDb();

			await saveFirstConsent({ address: EMAIL, displayedIds: DISPLAYED, acceptedIds: [] });

			expect(await findConsentRecord(EMAIL)).toBeNull();
		});

		it('neither adds nor withdraws anything for an address that already has a choice', async () => {
			await cleanDb();
			await insertRecord({ email: EMAIL.address, optinIds: ['x'] });

			await saveFirstConsent({ address: EMAIL, displayedIds: DISPLAYED, acceptedIds: ['y'] });

			expect((await findConsentRecord(EMAIL))?.optinIds).toEqual(['x']);
		});

		it('records nothing for the address of a customer who signed in with it', async () => {
			await cleanDb();
			await collections.personalInfo.insertOne({
				_id: new ObjectId(),
				user: { email: EMAIL.address }
			} as never);

			await saveFirstConsent({ address: EMAIL, displayedIds: DISPLAYED, acceptedIds: ['x'] });

			expect(await findConsentRecord(EMAIL)).toBeNull();
		});

		it('records nothing for the address of a customer signed in with Google & co', async () => {
			await cleanDb();
			await collections.personalInfo.insertOne({
				_id: new ObjectId(),
				user: { ssoIds: ['google:paul'], secondaryEmails: [EMAIL.address] }
			} as never);

			await saveFirstConsent({ address: EMAIL, displayedIds: DISPLAYED, acceptedIds: ['x'] });

			expect(await findConsentRecord(EMAIL)).toBeNull();
		});

		it('records nothing for an address a customer placed an order with while signed in', async () => {
			await cleanDb();
			await collections.orders.insertOne({
				_id: 'order-signed-in',
				user: { email: EMAIL.address }
			} as never);

			await saveFirstConsent({ address: EMAIL, displayedIds: DISPLAYED, acceptedIds: ['x'] });

			expect(await findConsentRecord(EMAIL)).toBeNull();
		});

		it('records nothing for an address a session is signed in with through Google & co', async () => {
			await cleanDb();
			await collections.sessions.insertOne({
				_id: new ObjectId(),
				sessionId: 'session-signed-in',
				sso: [
					{
						provider: 'google',
						id: 'paul',
						name: 'Paul',
						email: EMAIL.address,
						emailVerified: true
					}
				],
				expiresAt: new Date(Date.now() + 3600_000),
				createdAt: new Date(),
				updatedAt: new Date()
			});

			await saveFirstConsent({ address: EMAIL, displayedIds: DISPLAYED, acceptedIds: ['x'] });

			expect(await findConsentRecord(EMAIL)).toBeNull();
		});

		it('records nothing for an npub a customer placed an order with while signed in', async () => {
			await cleanDb();
			await collections.orders.insertOne({
				_id: 'order-signed-in-npub',
				user: { npub: NPUB.address }
			} as never);

			await saveFirstConsent({ address: NPUB, displayedIds: DISPLAYED, acceptedIds: ['x'] });

			expect(await findConsentRecord(NPUB)).toBeNull();
		});
	});

	describe('the choice sent by /checkout or /identity', () => {
		const shownByShop = runtimeConfig.displayNewsletterCommercialProspection;
		afterEach(() => {
			runtimeConfig.displayNewsletterCommercialProspection = shownByShop;
		});

		/** An empty database where the shop shows the opt-ins x and y, or none. */
		async function shop(showsOptins: boolean) {
			await cleanDb();
			runtimeConfig.displayNewsletterCommercialProspection = showsOptins;
			const now = new Date();
			await collections.consentOptins.insertMany(
				DISPLAYED.map((id, sortOrder) => ({
					_id: id,
					label: id,
					enabled: true,
					sortOrder,
					createdAt: now,
					updatedAt: now
				}))
			);
		}

		function ticked(...ids: string[]) {
			const formData = new FormData();
			for (const id of ids) {
				formData.append(CONSENT_OPTIN_FIELD, id);
			}
			return formData;
		}

		function send(
			locals: { email?: string; sso?: Array<Record<string, unknown>> },
			formData: FormData,
			typedAddress?: typeof EMAIL
		) {
			return recordConsentChoice({
				locals: { language: 'en', ...locals } as never,
				formData,
				typedAddress
			});
		}

		it('records nothing while the shop shows no opt-in', async () => {
			await shop(false);

			await send({ email: EMAIL.address }, ticked('x'));

			expect(await findConsentRecord(EMAIL)).toBeNull();
		});

		it('sets the choice of a signed-in customer, on the opt-ins shown only', async () => {
			await shop(true);
			await insertRecord({ email: EMAIL.address, optinIds: ['x'] });

			await send({ email: EMAIL.address }, ticked('y', 'not-shown'));

			expect((await findConsentRecord(EMAIL))?.optinIds).toEqual(['y']);
		});

		it('counts a session signed in with Google & co as signed in with its e-mail', async () => {
			await shop(true);
			await insertRecord({ email: EMAIL.address, optinIds: ['x'] });
			const sso = [{ provider: 'google', id: 'paul', email: EMAIL.address, emailVerified: true }];

			await send({ sso }, ticked('y'));

			expect((await findConsentRecord(EMAIL))?.optinIds).toEqual(['y']);
		});

		it('records the first choice of a visitor for the address typed at checkout', async () => {
			await shop(true);

			await send({}, ticked('x'), EMAIL);

			expect((await findConsentRecord(EMAIL))?.optinIds).toEqual(['x']);
		});

		it('never changes an existing choice for a visitor who is not signed in', async () => {
			await shop(true);
			await insertRecord({ email: EMAIL.address, optinIds: ['x'] });

			await send({}, ticked('y'), EMAIL);

			expect((await findConsentRecord(EMAIL))?.optinIds).toEqual(['x']);
		});

		it('records nothing for a visitor who typed no address', async () => {
			await shop(true);

			await send({}, ticked('x'));

			expect(await collections.consentRecords.countDocuments()).toBe(0);
		});
	});

	describe('signed-in customer', () => {
		it('replaces the opt-ins they were shown and keeps the others', async () => {
			await cleanDb();
			await insertRecord({ email: EMAIL.address, optinIds: ['x', 'hidden'] });

			await saveSignedInConsent({ address: EMAIL, displayedIds: DISPLAYED, acceptedIds: ['y'] });

			expect((await findConsentRecord(EMAIL))?.optinIds.sort()).toEqual(['hidden', 'y']);
		});

		it('finds a record holding an e-mail and an npub through the npub, and keeps only the npub', async () => {
			await cleanDb();
			await insertRecord({ email: EMAIL.address, npub: NPUB.address, optinIds: ['x'] });

			expect((await findConsentRecord(NPUB))?.optinIds).toEqual(['x']);

			await saveSignedInConsent({ address: NPUB, displayedIds: DISPLAYED, acceptedIds: ['y'] });

			const record = await findConsentRecord(NPUB);
			expect(record).toMatchObject({ npub: NPUB.address, optinIds: ['y'] });
			expect(record?.email).toBeUndefined();
			expect(await findConsentRecord(EMAIL)).toBeNull();
		});

		it('finds a record holding an e-mail and an npub through the e-mail, and keeps only the e-mail', async () => {
			await cleanDb();
			await insertRecord({ email: EMAIL.address, npub: NPUB.address, optinIds: ['x'] });

			await saveSignedInConsent({ address: EMAIL, displayedIds: DISPLAYED, acceptedIds: ['x'] });

			const record = await findConsentRecord(EMAIL);
			expect(record).toMatchObject({ email: EMAIL.address, optinIds: ['x'] });
			expect(record?.npub).toBeUndefined();
			expect(await findConsentRecord(NPUB)).toBeNull();
		});
	});

	describe('address a session is signed in with', () => {
		it('counts an e-mail attested by the sign-in provider like an e-mail sign-in link', () => {
			expect(
				signedInConsentAddress({ sso: [{ email: EMAIL.address, emailVerified: true }] })
			).toEqual(EMAIL);
		});

		it('ignores an e-mail the sign-in provider does not attest', () => {
			expect(signedInConsentAddress({ sso: [{ email: EMAIL.address }] })).toBeNull();
		});
	});

	describe('acceptance dates', () => {
		it('dates each opt-in when it is accepted, and keeps that date on later saves', async () => {
			await cleanDb();
			await saveSignedInConsent({ address: EMAIL, displayedIds: DISPLAYED, acceptedIds: ['x'] });
			const first = await findConsentRecord(EMAIL);
			const acceptedX = first?.acceptedAt?.x;
			expect(acceptedX).toBeInstanceOf(Date);

			await saveSignedInConsent({
				address: EMAIL,
				displayedIds: DISPLAYED,
				acceptedIds: ['x', 'y']
			});

			const second = await findConsentRecord(EMAIL);
			expect(second?.acceptedAt?.x?.getTime()).toBe(acceptedX?.getTime());
			expect(second?.acceptedAt?.y).toBeInstanceOf(Date);
		});

		it('drops the date of an opt-in the customer unticks', async () => {
			await cleanDb();
			await saveSignedInConsent({ address: EMAIL, displayedIds: DISPLAYED, acceptedIds: ['x'] });

			await saveSignedInConsent({ address: EMAIL, displayedIds: DISPLAYED, acceptedIds: [] });

			const record = await findConsentRecord(EMAIL);
			expect(record?.optinIds).toEqual([]);
			expect(record?.acceptedAt?.x).toBeUndefined();
		});

		it('leaves undated an answer given before acceptance dates were kept', async () => {
			await cleanDb();
			await insertRecord({ email: EMAIL.address, optinIds: ['x'] });

			await saveSignedInConsent({
				address: EMAIL,
				displayedIds: DISPLAYED,
				acceptedIds: ['x', 'y']
			});

			const record = await findConsentRecord(EMAIL);
			expect(record?.acceptedAt?.x).toBeUndefined();
			expect(record?.acceptedAt?.y).toBeInstanceOf(Date);
		});

		it('dates the first choice of a visitor who is not signed in', async () => {
			await cleanDb();

			await saveFirstConsent({ address: EMAIL, displayedIds: DISPLAYED, acceptedIds: ['x'] });

			expect((await findConsentRecord(EMAIL))?.acceptedAt?.x).toBeInstanceOf(Date);
		});
	});

	describe('migration of the existing answers', () => {
		async function migrate() {
			const migration = migrations.find((m) =>
				m._id.equals(new ObjectId('6b35c2a0e92e590e85af2834'))
			);
			if (!migration || !('batched' in migration && migration.batched)) {
				throw new Error('batched migration not found');
			}
			await migration.run();
		}

		async function insertFile(fields: Record<string, unknown>, updatedAt: string) {
			await collections.personalInfo.insertOne({
				_id: new ObjectId(),
				...fields,
				createdAt: new Date(updatedAt),
				updatedAt: new Date(updatedAt)
			} as never);
		}

		it('gathers a customer file holding an e-mail and an npub into one record with both', async () => {
			await cleanDb();
			await insertFile(
				{ email: EMAIL.address, npub: NPUB.address, newsletter: { seller: true, partner: true } },
				'2026-01-01'
			);

			await migrate();

			const record = await findConsentRecord(EMAIL);
			expect(record).toMatchObject({ email: EMAIL.address, npub: NPUB.address });
			expect(record?.optinIds.sort()).toEqual(['partner', 'seller']);
			expect((await findConsentRecord(NPUB))?._id).toEqual(record?._id);
		});

		it('keeps the most recent answer of an address several files hold, never adding them up', async () => {
			await cleanDb();
			await insertFile(
				{ email: EMAIL.address, newsletter: { seller: true, partner: false } },
				'2025-03-01'
			);
			await insertFile(
				{ user: { email: EMAIL.address }, newsletter: { seller: false, partner: true } },
				'2025-10-01'
			);

			await migrate();

			expect((await findConsentRecord(EMAIL))?.optinIds).toEqual(['partner']);
		});

		it('withdraws everything when the most recent file of an address unticked everything', async () => {
			await cleanDb();
			await insertFile(
				{ user: { email: EMAIL.address }, newsletter: { seller: false, partner: false } },
				'2025-10-01'
			);
			await insertFile(
				{ email: EMAIL.address, newsletter: { seller: true, partner: false } },
				'2025-03-01'
			);

			await migrate();

			expect((await findConsentRecord(EMAIL))?.optinIds ?? []).toEqual([]);
		});

		it('finds the address of a customer signed in with Google & co', async () => {
			await cleanDb();
			await insertFile(
				{
					user: { ssoIds: ['google:paul'], secondaryEmails: [EMAIL.address] },
					newsletter: { seller: true, partner: false }
				},
				'2025-10-01'
			);

			await migrate();

			expect((await findConsentRecord(EMAIL))?.optinIds).toEqual(['seller']);
		});
	});
});
