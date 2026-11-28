/** The same type with its intersections and aliases flattened, so that two spellings compare equal. */
type Flat<T> = T extends object ? { [K in keyof T]: Flat<T[K]> } : T;

/** True when both types are the same type, not merely assignable to one another. */
export type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
	? true
	: false;

/**
 * Compile-time proof that a schema describes exactly the type the code answers with:
 * `const proof: Exactly<z.infer<typeof schema>, TheType> = true;` stops compiling when they differ,
 * by a missing, an extra or an optional field as much as by a type.
 */
export type Exactly<A, B> = Same<Flat<A>, Flat<B>> extends true ? true : never;
