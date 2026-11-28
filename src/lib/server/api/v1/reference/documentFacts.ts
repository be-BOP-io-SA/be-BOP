type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Replaces every `$ref` by what it points at, so a fact says where a field is, not where it is defined. */
function resolveRefs(node: Json, root: Json, seen: string[] = []): Json {
	if (Array.isArray(node)) {
		return node.map((child) => resolveRefs(child, root, seen));
	}
	if (node && typeof node === 'object') {
		const ref = node.$ref;
		if (typeof ref === 'string' && ref.startsWith('#/')) {
			if (seen.includes(ref)) {
				return { $ref: ref };
			}
			const target = ref
				.slice(2)
				.split('/')
				.reduce<Json>((current, key) => (current as { [key: string]: Json })[key], root);
			const siblings = Object.fromEntries(Object.entries(node).filter(([key]) => key !== '$ref'));
			return {
				...(resolveRefs(target, root, [...seen, ref]) as { [key: string]: Json }),
				...(resolveRefs(siblings, root, seen) as { [key: string]: Json })
			};
		}
		const resolved = Object.fromEntries(
			Object.entries(node).map(([key, child]) => [key, resolveRefs(child, root, seen)])
		);
		// An `allOf` of one schema is that schema, whatever else sits beside it.
		const { allOf, ...siblings } = resolved;
		return Array.isArray(allOf) && allOf.length === 1
			? { ...(allOf[0] as object), ...siblings }
			: resolved;
	}
	return node;
}

const SORTED_LISTS = new Set(['required', 'enum', 'tags']);

function collect(node: Json, path: string, into: string[]): void {
	if (Array.isArray(node)) {
		const last = path.slice(path.lastIndexOf('.') + 1);
		if (last === 'parameters') {
			// A parameter is told apart by where it is and what it is called, not by its rank.
			for (const parameter of node as Array<{ in: string; name: string }>) {
				collect(parameter, `${path}[${parameter.in}:${parameter.name}]`, into);
			}
			return;
		}
		const items = SORTED_LISTS.has(last)
			? [...node].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
			: node;
		if (!items.length) {
			into.push(`${path} = []`);
		}
		items.forEach((child, index) => collect(child, `${path}[${index}]`, into));
		return;
	}
	if (node && typeof node === 'object') {
		const keys = Object.keys(node);
		if (!keys.length) {
			into.push(`${path} = {}`);
		}
		for (const key of keys) {
			collect(node[key], `${path}.${key}`, into);
		}
		return;
	}
	into.push(`${path} = ${JSON.stringify(node)}`);
}

/**
 * The document as a flat, sorted list of `place = value` lines, each operation read with its
 * references resolved. Two documents say the same thing when their lists are equal, whatever the
 * way their schemas are written.
 */
export function documentFacts(document: unknown): string[] {
	const root = document as { [key: string]: Json };
	const facts: string[] = [];
	for (const [key, value] of Object.entries(root)) {
		if (key === 'components') {
			// Only what an operation reaches is said; the shared definitions are read through them.
			const { securitySchemes } = value as { securitySchemes?: Json };
			if (securitySchemes !== undefined) {
				collect(securitySchemes, 'components.securitySchemes', facts);
			}
			continue;
		}
		collect(resolveRefs(value, root as Json), key, facts);
	}
	return facts.sort();
}
