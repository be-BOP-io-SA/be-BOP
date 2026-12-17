import { z, type ZodTypeAny } from 'zod';

/**
 * The same schema, but one that refuses any field it does not know, at every depth. A response
 * schema ignores them, so a field the code sends and the schema never mentions would go unseen;
 * checked with this one, it fails the test that sends it.
 */
export function strictly(schema: ZodTypeAny): ZodTypeAny {
	const definition = schema._def as { typeName: string } & Record<string, unknown>;
	switch (definition.typeName) {
		case 'ZodObject': {
			const shape = (schema as z.AnyZodObject).shape;
			return z
				.object(
					Object.fromEntries(
						Object.entries(shape).map(([key, child]) => [key, strictly(child as ZodTypeAny)])
					)
				)
				.strict();
		}
		case 'ZodArray':
			return z.array(strictly((schema as z.ZodArray<ZodTypeAny>).element));
		case 'ZodOptional':
			return strictly((schema as z.ZodOptional<ZodTypeAny>).unwrap()).optional();
		case 'ZodNullable':
			return strictly((schema as z.ZodNullable<ZodTypeAny>).unwrap()).nullable();
		case 'ZodRecord':
			return z.record(
				(definition.keyType as ZodTypeAny) ?? z.string(),
				strictly(definition.valueType as ZodTypeAny)
			);
		case 'ZodUnion':
			return z.union(
				(definition.options as ZodTypeAny[]).map(strictly) as [
					ZodTypeAny,
					ZodTypeAny,
					...ZodTypeAny[]
				]
			);
		case 'ZodEffects':
			return strictly(definition.schema as ZodTypeAny);
		default:
			return schema;
	}
}
