import { expect, test, type BrowserContext, type Locator } from './client-ip.js';
import { MongoClient, ObjectId } from 'mongodb';
import { createHash, randomUUID } from 'node:crypto';

const E2E_DB = 'bebop-e2e';
const MANAGER_ROLE = 'e2e-arm-manager';
const ARM_ONLY_ROLE = 'e2e-arm-only';
const SEO_FENCED_ROLE = 'e2e-arm-seo-fenced';
const SEO_PAGE_ROLE = 'e2e-arm-seo-page';
const MANAGER_LOGIN = 'e2e-arm-manager';
const SEO_FENCED_LOGIN = 'e2e-arm-seo-fenced';
const ARM_ONLY_LOGIN = 'e2e-arm-only';
const STAFF_LOGIN = 'e2e-arm-staff';

async function withDb<T>(run: (db: ReturnType<MongoClient['db']>) => Promise<T>): Promise<T> {
	const client = await MongoClient.connect(process.env.MONGODB_URL || 'mongodb://127.0.0.1:27017');
	try {
		return await run(client.db(E2E_DB));
	} finally {
		await client.close();
	}
}

async function cleanUp() {
	await withDb(async (db) => {
		const users = await db
			.collection('users')
			.find({
				login: {
					$in: [MANAGER_LOGIN, ARM_ONLY_LOGIN, SEO_FENCED_LOGIN, STAFF_LOGIN]
				}
			})
			.toArray();
		await db.collection('sessions').deleteMany({ userId: { $in: users.map((u) => u._id) } });
		await db.collection('users').deleteMany({ _id: { $in: users.map((u) => u._id) } });
		await db.collection('roles').deleteMany({
			_id: {
				$in: [MANAGER_ROLE, ARM_ONLY_ROLE, SEO_FENCED_ROLE, SEO_PAGE_ROLE] as never[]
			}
		});
	});
}

async function seedUser(login: string, roleId: string, hasPosOptions = false) {
	const _id = new ObjectId();
	await withDb((db) =>
		db.collection('users').insertOne({
			_id,
			login,
			roleId,
			hasPosOptions,
			recovery: { email: `${login}@example.com` },
			createdAt: new Date(),
			updatedAt: new Date()
		})
	);
	return _id;
}

/** Signs a context in as `userId` without the login form, which allows ten attempts per run. */
async function signIn(context: BrowserContext, userId: ObjectId) {
	const token = randomUUID();
	await withDb((db) =>
		db.collection('sessions').insertOne({
			_id: new ObjectId(),
			sessionId: createHash('sha256').update(token).digest('hex'),
			userId,
			createdAt: new Date(),
			updatedAt: new Date(),
			expiresAt: new Date(Date.now() + 3600_000)
		})
	);
	await context.clearCookies();
	await context.addCookies([
		{ name: 'bootik-session', value: token, url: 'http://localhost:5012' }
	]);
}

/** Playwright 1.32 does not see a disabled `<option>` as disabled, so read the property. */
function offeredRoles(select: Locator) {
	return select
		.locator('option')
		.evaluateAll((options) =>
			(options as HTMLOptionElement[]).filter((o) => !o.disabled).map((o) => o.value)
		);
}

const role = (
	_id: string,
	name: string,
	write: string[],
	hasPosOptions = false,
	forbidden: string[] = []
) => ({
	_id,
	name,
	hasPosOptions,
	permissions: { read: [], write, forbidden },
	createdAt: new Date(),
	updatedAt: new Date()
});

let managerId: ObjectId;
let armOnlyId: ObjectId;
let seoFencedId: ObjectId;
let staffId: ObjectId;

test.beforeAll(async () => {
	await cleanUp();
	await withDb((db) =>
		db
			.collection('roles')
			.insertMany([
				role(MANAGER_ROLE, 'E2E manager', ['/admin/*']),
				role(ARM_ONLY_ROLE, 'E2E ARM only', ['/admin/arm/*']),
				role(SEO_FENCED_ROLE, 'E2E SEO fenced', ['/admin/*'], false, ['/admin/seo/advanced/*']),
				role(SEO_PAGE_ROLE, 'E2E SEO page', ['/admin/seo'])
			] as never[])
	);
	managerId = await seedUser(MANAGER_LOGIN, MANAGER_ROLE);
	seoFencedId = await seedUser(SEO_FENCED_LOGIN, SEO_FENCED_ROLE);
	armOnlyId = await seedUser(ARM_ONLY_LOGIN, ARM_ONLY_ROLE);
	staffId = await seedUser(STAFF_LOGIN, 'ticket-checker');
});

test.afterAll(cleanUp);

test('a manager without point of sale ticks it for a user and saves', async ({ page, context }) => {
	const staffRow = page.locator(`form[action$="/arm/user/${staffId}?/update"]`);
	const staffPos = staffRow.locator('input[name="hasPosOptions"]');

	await signIn(context, managerId);
	try {
		await expect(async () => {
			await page.goto('/admin/arm');
			await staffPos.check({ timeout: 1000 });
			await expect(staffPos).toBeChecked({ timeout: 1000 });
		}).toPass();
		await expect(staffPos).toBeEnabled();
		await staffRow.locator('button[title="Save"]').click();

		await expect
			.poll(
				async () =>
					(await withDb((db) => db.collection('users').findOne({ _id: staffId })))?.hasPosOptions
			)
			.toBe(true);
	} finally {
		await withDb((db) =>
			db.collection('users').updateOne({ _id: staffId }, { $set: { hasPosOptions: false } })
		);
	}
});

test('the role error names each allowed role once', async ({ page, context }) => {
	await signIn(context, managerId);
	const response = await page.request.post(`/admin/arm/user/${staffId}?/update`, {
		form: {
			login: STAFF_LOGIN,
			recoveryEmail: `${STAFF_LOGIN}@example.com`,
			roleId: 'e2e-arm-no-such-role',
			status: 'enabled'
		},
		headers: { origin: 'http://localhost:5012' }
	});

	expect(response.status()).toBe(422);
	const body = await response.text();
	expect(body.match(/ticket-checker/g)).toHaveLength(1);
});

test('a manager limited to the ARM creates and edits roles and users, whatever their role', async ({
	page,
	context
}) => {
	await signIn(context, armOnlyId);
	await page.goto('/admin/arm');

	await expect(page.getByRole('heading', { name: 'Users' })).toBeVisible();
	await expect(page.getByRole('link', { name: 'Create a role' })).toBeVisible();
	await expect(
		page.locator(`form[action$="/arm/role/ticket-checker?/update"] button[title="Save"]`)
	).toBeEnabled();
	await expect(
		page.locator(`form[action$="/arm/user/${staffId}?/update"] button[title="Save"]`)
	).toBeEnabled();
	const ownRow = page.locator(`form[action$="/arm/user/${armOnlyId}?/update"]`);
	await expect(ownRow.locator('select[name="roleId"]')).toBeEnabled();

	await page.getByRole('link', { name: 'Create a user' }).click();
	await expect(page.getByRole('heading', { name: 'Create a user' })).toBeVisible();
	// Every role but the super admin one is offered, wider ones included.
	expect(await offeredRoles(page.locator('select[name="roleId"]'))).toEqual(
		expect.arrayContaining([ARM_ONLY_ROLE, MANAGER_ROLE, 'point-of-sale'])
	);
});

test('a manager who is not the super admin saves the analytics script', async ({
	page,
	context
}) => {
	const snippet = '<!-- e2e analytics -->';
	const stored = () =>
		withDb((db) =>
			db.collection('runtimeConfig').findOne({ _id: 'analyticsScriptSnippet' as never })
		);
	const before = await stored();

	await signIn(context, managerId);
	try {
		const field = page.locator('textarea[name="analyticsScriptSnippet"]');
		await expect(async () => {
			await page.goto('/admin/config');
			await field.fill(snippet, { timeout: 1000 });
			await expect(field).toHaveValue(snippet, { timeout: 1000 });
		}).toPass();
		await page.getByRole('button', { name: 'Update' }).click();

		await expect.poll(async () => (await stored())?.data).toBe(snippet);
	} finally {
		await withDb(async (db) => {
			const config = db.collection('runtimeConfig');
			if (before) {
				await config.replaceOne({ _id: 'analyticsScriptSnippet' as never }, before);
			} else {
				await config.deleteOne({ _id: 'analyticsScriptSnippet' as never });
			}
		});
	}
});

test('a manager with a forbidden subpage can open the page next to a role naming one page', async ({
	page,
	context
}) => {
	await signIn(context, seoFencedId);
	const response = await page.goto('/admin/arm/user/new');

	expect(response?.status()).toBe(200);
	expect(await offeredRoles(page.locator('select[name="roleId"]'))).toEqual(
		expect.arrayContaining([SEO_FENCED_ROLE, SEO_PAGE_ROLE])
	);
});
