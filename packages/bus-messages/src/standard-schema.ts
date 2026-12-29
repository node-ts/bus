/**
 * A schema of any library that implements [Standard Schema](https://standardschema.dev), such as Zod, Valibot or
 * ArkType. It's the part of that interface the bus uses, so the bus doesn't depend on it or on a library.
 */
export interface StandardSchema<TInput = unknown, TOutput = TInput> {
  /**
   * What the library provides for others to use the schema with
   */
  readonly '~standard': {
    /**
     * The version of the interface
     */
    readonly version: 1

    /**
     * The name of the library
     */
    readonly vendor: string

    /**
     * Checks a value, and transforms it if the schema does. The bus only accepts a schema that does so synchronously.
     */
    readonly validate: (
      value: unknown
    ) => StandardSchemaResult<TOutput> | Promise<StandardSchemaResult<TOutput>>

    /**
     * The types the schema takes and returns. It's only there for the compiler.
     */
    readonly types?:
      { readonly input: TInput; readonly output: TOutput } | undefined
  }
}

/**
 * What a schema makes of a value: its output, or the issues it found
 */
export type StandardSchemaResult<TOutput> =
  | { readonly value: TOutput; readonly issues?: undefined }
  | { readonly issues: ReadonlyArray<StandardSchemaIssue> }

/**
 * One thing that's wrong with a value. Its text and path can hold parts of the value, so don't log them.
 */
export interface StandardSchemaIssue {
  /**
   * What's wrong
   */
  readonly message: string

  /**
   * Where in the value it is
   */
  readonly path?:
    ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined
}

/**
 * The type a schema takes
 */
export type SchemaInput<TSchema extends StandardSchema> = NonNullable<
  TSchema['~standard']['types']
>['input']

/**
 * The type a schema returns
 */
export type SchemaOutput<TSchema extends StandardSchema> = NonNullable<
  TSchema['~standard']['types']
>['output']

/**
 * Whether a value is a schema. ArkType's are functions.
 * @internal
 */
export const isStandardSchema = (value: unknown): value is StandardSchema =>
  ((typeof value === 'object' && value !== null) ||
    typeof value === 'function') &&
  '~standard' in value
