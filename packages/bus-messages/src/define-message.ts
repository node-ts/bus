import { applySchema } from './apply-schema'
import { DefineMessageOptions } from './define-message-options'
import { MessageSchemaMismatch, MessageSchemaNotRecognized } from './error'
import {
  DefinedMessage,
  MessageDefinition,
  SchemaMessage,
  SchemaMessageDefinition
} from './message-declaration'
import {
  isStandardSchema,
  SchemaInput,
  SchemaOutput,
  StandardSchema
} from './standard-schema'
import { HasMethod, UnrestoredFields } from './unrestored-fields'

/** Which of the fields the bus adds are in a type, or in any member of a union */
type ReservedFields<T> = T extends unknown
  ? Extract<keyof T, '$name' | '$version'>
  : never

/**
 * `unknown` for a schema that a message can be declared with, and otherwise a type naming the problem, which no schema
 * matches, so the compiler reports it
 * @internal
 */
export type CheckedSchema<TSchema extends StandardSchema<any, object>> =
  // Puts off reading the types, which the compiler would otherwise do for each message that has no schema too
  TSchema extends unknown
    ? CheckedTypes<SchemaInput<TSchema>, SchemaOutput<TSchema>>
    : never

type CheckedTypes<TInput, TOutput> = [TInput] extends [object]
  ? [TInput] extends [readonly unknown[]]
    ? { 'A message is an object of fields, not an array': never }
    : [ReservedFields<TInput> | ReservedFields<TOutput>] extends [never]
      ? [UnrestoredFields<TInput>] extends [never]
        ? HasMethod<TOutput> extends true
          ? {
              "A schema's output must be a plain object, not a class instance": never
            }
          : unknown
        : {
            "JSON can't carry these fields of the schema's input. Take a JSON type such as an ISO string, and transform it": UnrestoredFields<TInput>
          }
      : {
          'Leave $name and $version out of the schema. The bus adds them': never
        }
  : { 'A message is an object of fields': never }

/**
 * Declares the fields of a message, with a schema or with a type only. `defineCommand(name)` and `defineEvent(name)`
 * return it.
 */
export interface DefineMessage<TName extends string> {
  /**
   * Declares the fields with a schema. The message is sent as the schema's input, which is checked when the message is
   * created. The schema is applied to each message that's received, and handlers get its output.
   * @param schema a schema of any library that implements Standard Schema, such as Zod, Valibot or ArkType. It must be
   * synchronous, take an object of JSON types, and leave out `$name` and `$version`.
   * @returns the definition
   * @throws MessageSchemaNotRecognized if it isn't a schema, or is `undefined` because of a circular import
   */
  <TSchema extends StandardSchema<any, object>>(
    schema: TSchema & CheckedSchema<TSchema>
  ): SchemaMessageDefinition<
    SchemaMessage<TName, SchemaOutput<TSchema> & object>,
    SchemaInput<TSchema> & object
  >

  // Last, since that's the one ReturnType uses
  /**
   * Declares the fields as a type, which is only checked by the compiler
   * @returns the definition
   */
  <TData extends object = {}>(): MessageDefinition<
    DefinedMessage<TName, TData>,
    TData
  >
}

/**
 * Creates the function that `defineCommand` and `defineEvent` return
 * @throws MessageSchemaNotRecognized if the options are a schema
 */
export const defineMessage = <TName extends string>(
  name: TName,
  options: DefineMessageOptions | undefined
): DefineMessage<TName> => {
  if (isStandardSchema(options)) {
    throw new MessageSchemaNotRecognized(name, 'it was passed as the options')
  }
  const version = options?.version ?? 0
  const create = (data: object | undefined) => ({
    ...data,
    $name: name,
    $version: version
  })

  // The number of arguments tells a missing schema from an undefined one
  return ((...args: unknown[]) => {
    // An arrow function has no prototype, which is how the bus tells a definition from a message class
    if (!args.length) {
      return Object.assign((data?: object) => create(data), { NAME: name })
    }
    const [schema] = args
    if (!isStandardSchema(schema)) {
      throw new MessageSchemaNotRecognized(
        name,
        schema === undefined
          ? "it's undefined"
          : "it doesn't implement Standard Schema"
      )
    }
    const createMatching = (data?: object) => {
      const message = create(data)
      const applied = applySchema(
        schema as StandardSchema<any, object>,
        message
      )
      if ('mismatch' in applied) {
        throw new MessageSchemaMismatch(name, applied.mismatch)
      }
      // Not the output: the receiver applies the schema, which rarely accepts its own output
      return message
    }
    return Object.assign(createMatching, {
      NAME: name,
      schema,
      '~schema': {}
    })
  }) as unknown as DefineMessage<TName>
}
