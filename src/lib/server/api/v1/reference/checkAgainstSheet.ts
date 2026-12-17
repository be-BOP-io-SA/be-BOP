import type { ZodTypeAny } from 'zod';
import { sharedSchemas } from '../sheets';
import type { RouteSheet, SchemaSpec } from '../sheets/routeSheet';
import type { CapturedResponse } from './captureResponses';
import { strictly } from './strictSchema';

/** The zod schema a spec stands for, when it is one. */
export function zodOf(spec: SchemaSpec | undefined): ZodTypeAny | undefined {
	if (!spec) {
		return undefined;
	}
	if ('ref' in spec) {
		return zodOf(sharedSchemas[spec.ref]);
	}
	return 'zod' in spec ? spec.zod : spec;
}

/** What is wrong with the data, by place, or nothing. */
function problemsOf(schema: ZodTypeAny, data: unknown): string[] {
	const parsed = strictly(schema).safeParse(data);
	return parsed.success
		? []
		: parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
}

/**
 * Checks a real answer against what the sheet of its operation says about it, refusing any field the
 * sheet does not describe. The answers that carry no JSON body worth checking (a redirect, a page, an
 * empty 304) are not checked, and `checked` says whether this one was.
 */
export function checkAgainstSheet(
	sheet: RouteSheet,
	status: number,
	response: CapturedResponse
): { checked: boolean; problems: string[] } {
	const contentType = response.headers['content-type'] ?? '';
	if (contentType.includes('text/event-stream')) {
		const schema = zodOf(sheet.eventData);
		if (!schema) {
			return { checked: false, problems: [] };
		}
		const frames = String(response.body)
			.split('\n')
			.filter((line) => line.startsWith('data: '))
			.map((line) => JSON.parse(line.slice('data: '.length)) as unknown);
		return {
			checked: frames.length > 0,
			problems: frames.flatMap((frame, index) =>
				problemsOf(schema, frame).map((problem) => `event ${index}: ${problem}`)
			)
		};
	}
	const schema = contentType.includes('json') ? zodOf(sheet.responses[status]?.schema) : undefined;
	return schema
		? { checked: true, problems: problemsOf(schema, response.body) }
		: { checked: false, problems: [] };
}
