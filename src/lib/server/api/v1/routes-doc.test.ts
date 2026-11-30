import { describe, expect, it } from 'vitest';
import { buildOpenApiDocument } from './openapi';
import { routeSheets } from './sheets';
import type { RouteSheet } from './sheets/routeSheet';
import { zodOf } from './reference/checkAgainstSheet';

/** The route files as text: the test reads what the routes say, it does not run them. */
const routeFiles = import.meta.glob('/src/routes/api/v1/**/+server.ts', {
	query: '?raw',
	import: 'default',
	eager: true
}) as Record<string, string>;

/** The sheets, by the name a route imports them under. */
const sheetsByName = new Map<string, RouteSheet>(
	Object.values(
		import.meta.glob<Record<string, unknown>>('./sheets/*.ts', { eager: true })
	).flatMap((module) =>
		Object.entries(module).filter((entry): entry is [string, RouteSheet] =>
			entry[0].endsWith('Sheet')
		)
	)
);

type RouteOperation = { path: string; verb: string; scope: string | null };

const VERBS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

function addressOf(file: string): string | null {
	const segments = file
		.replace('/src/routes', '')
		.replace('/+server.ts', '')
		.split('/')
		.filter(Boolean);
	// The catch-all answers every unknown address with a 404: it is no operation.
	if (segments.some((segment) => segment.startsWith('[...'))) {
		return null;
	}
	return '/' + segments.map((segment) => segment.replace(/^\[(.+)\]$/, '{$1}')).join('/');
}

/** The right a handler asks for, written out or read from the sheet it names. */
function scopeAskedBy(handler: string, path: string, verb: string): string | null {
	const written = /requireApiKey\(event, '([a-z]+:[a-z]+)'\)/.exec(handler)?.[1];
	if (written) {
		return written;
	}
	const sheetName = /requireApiKey\(event, (\w+Sheet)\.scope\)/.exec(handler)?.[1];
	if (!sheetName) {
		return null;
	}
	const sheet = sheetsByName.get(sheetName);
	if (!sheet || sheet.path !== path || sheet.method !== verb.toLowerCase()) {
		return `the sheet ${sheetName} is not the one of ${verb} ${path}`;
	}
	return sheet.scope ?? null;
}

function operationsOfRoutes(): RouteOperation[] {
	const operations: RouteOperation[] = [];
	for (const [file, source] of Object.entries(routeFiles)) {
		const path = addressOf(file);
		if (!path) {
			continue;
		}
		for (const verb of VERBS) {
			const handler = new RegExp(
				`export const ${verb}: RequestHandler[\\s\\S]*?(?=\\nexport const |$)`
			);
			const body = handler.exec(source)?.[0];
			if (!body) {
				continue;
			}
			operations.push({ path, verb: verb.toLowerCase(), scope: scopeAskedBy(body, path, verb) });
		}
	}
	return operations.sort((a, b) => `${a.path} ${a.verb}`.localeCompare(`${b.path} ${b.verb}`));
}

function operationsOfDocument(): RouteOperation[] {
	const doc = buildOpenApiDocument();
	const operations: RouteOperation[] = [];
	for (const [path, item] of Object.entries(doc.paths)) {
		for (const [verb, operation] of Object.entries(item as Record<string, unknown>)) {
			const security = (operation as { security?: Array<Record<string, string[]>> }).security;
			const scopes = new Set((security ?? []).flatMap((entry) => Object.values(entry).flat()));
			operations.push({ path, verb, scope: [...scopes][0] ?? null });
		}
	}
	return operations.sort((a, b) => `${a.path} ${a.verb}`.localeCompare(`${b.path} ${b.verb}`));
}

describe('the routes and the API document', () => {
	it('find the 23 operations of the routes', () => {
		expect(operationsOfRoutes()).toHaveLength(23);
	});

	it('describe the same addresses and verbs', () => {
		const key = (operation: RouteOperation) => `${operation.verb.toUpperCase()} ${operation.path}`;
		expect(operationsOfDocument().map(key)).toEqual(operationsOfRoutes().map(key));
	});

	it('require, on every operation, the right the route asks for', () => {
		expect(operationsOfDocument()).toEqual(operationsOfRoutes());
	});

	it('are generated from sheets that are all in the registry and all have a route', () => {
		const inRegistry = new Set(routeSheets);
		expect([...sheetsByName.values()].filter((sheet) => !inRegistry.has(sheet))).toEqual([]);
		const routes = new Set(operationsOfRoutes().map((o) => `${o.verb} ${o.path}`));
		expect(routeSheets.filter((sheet) => !routes.has(`${sheet.method} ${sheet.path}`))).toEqual([]);
	});

	it('are validated, on every operation that takes a body, by the schema the sheet describes', () => {
		const schemaModules = Object.values(
			import.meta.glob<Record<string, unknown>>(
				['./schemas/*.ts', '!./schemas/*.test.ts', './pos/schemas.ts'],
				{
					eager: true
				}
			)
		);
		const nameOf = (schema: unknown) =>
			schemaModules.flatMap((module) =>
				Object.entries(module).filter(([, exported]) => exported === schema)
			)[0]?.[0];

		const checked: string[] = [];
		for (const sheet of routeSheets.filter((candidate) => candidate.requestBody)) {
			const schema = zodOf(sheet.requestBody?.schema);
			const name = nameOf(schema);
			const [file] =
				Object.entries(routeFiles).find(([path]) => addressOf(path) === sheet.path) ?? [];
			const source = file ? routeFiles[file] : '';
			expect(
				name,
				`the schema of ${sheet.operationId} is exported by no schemas module`
			).toBeTruthy();
			expect(source, sheet.operationId).toContain(`${name}.safeParse(`);
			checked.push(sheet.operationId);
		}
		expect(checked.sort()).toEqual([
			'addOrderLabel',
			'addOrderNote',
			'authorizePosOperator',
			'postOrders',
			'pushPosSales'
		]);
	});
});
