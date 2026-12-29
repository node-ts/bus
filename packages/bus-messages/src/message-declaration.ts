import { Message } from './message'
import { StandardSchema } from './standard-schema'

/**
 * The fields of a message, without its `$name` and `$version`
 */
export type MessageData<TMessage extends Message> = Omit<
  TMessage,
  '$name' | '$version'
>

/**
 * A message declared with `defineCommand` or `defineEvent`: its fields, plus its `$name` and `$version`
 */
export type DefinedMessage<
  TName extends string,
  TData extends object
> = TData & {
  readonly $name: TName
  readonly $version: number
}

/**
 * A message class. Its static `NAME` must be the `$name` of its instances, so the bus can read which
 * message it is without constructing it.
 * @example
 * class PlaceOrder extends Command {
 *   static readonly NAME = '@my-org/orders/place-order'
 *   readonly $name = PlaceOrder.NAME
 *   $version = 0
 * }
 */
export interface MessageClass<TMessage extends Message = Message> {
  new (...args: any[]): TMessage

  /**
   * The `$name` of every instance of the class
   */
  readonly NAME: string
}

/**
 * A message declared with `defineCommand` or `defineEvent`: a function that creates the message from
 * its fields. Messages it creates, and messages of its type that are received, are plain objects.
 * @example
 * const PlaceOrder = defineCommand('@my-org/orders/place-order')<{ orderId: string }>()
 * const placeOrder = PlaceOrder({ orderId: '1' })
 */
export interface MessageDefinition<
  TMessage extends Message = Message,
  TData extends object = MessageData<TMessage>
> {
  /**
   * Creates a message
   * @param data the fields of the message. They're copied, and `$name` and `$version` are added.
   * It can be left out when the message has no required fields.
   * @returns the message
   */
  (...data: {} extends TData ? [data?: TData] : [data: TData]): TMessage

  /**
   * The `$name` of every message it creates
   */
  readonly NAME: TMessage['$name']

  /**
   * Keeps a definition with a schema from being taken for one without, whose handlers get what it creates
   * @internal
   */
  readonly '~schema'?: undefined
}

/**
 * The `$version` of a message that's declared with a schema: a number, which says in its type only that the schema of
 * that `$name` restores the message, so it doesn't need message types
 */
export type SchemaVersion<TName extends string = string> = number & {
  readonly '~schema'?: TName
}

/**
 * A message declared with a schema, as its handlers get it: the output of the schema, plus its `$name` and `$version`
 */
export type SchemaMessage<
  TName extends string,
  TOutput extends object
> = TOutput & {
  readonly $name: TName
  readonly $version: SchemaVersion<TName>
}

/**
 * A message declared with `defineCommand` or `defineEvent` and a schema. Messages are created from the schema's input,
 * and sent as that. The bus applies the schema to those it receives, and handlers get its output.
 * @example
 * const PlaceOrder = defineCommand('@my-org/orders/place-order')(
 *   z.object({ placedAt: z.iso.datetime().transform(text => new Date(text)) })
 * )
 * const placeOrder = PlaceOrder({ placedAt: '2026-01-01T00:00:00Z' })
 */
export interface SchemaMessageDefinition<
  TMessage extends Message = Message,
  TInput extends object = MessageData<TMessage>
> {
  /**
   * Creates a message, once the schema has checked it
   * @param data the fields of the message, as the schema takes them. They're copied, and `$name` and `$version` are
   * added. It can be left out when the message has no required fields.
   * @returns the message as it's sent, not what the schema returns
   * @throws MessageSchemaMismatch if the fields don't match the schema
   */
  (
    ...data: {} extends TInput ? [data?: TInput] : [data: TInput]
  ): DefinedMessage<TMessage['$name'], TInput>

  /**
   * The `$name` of every message it creates
   */
  readonly NAME: TMessage['$name']

  /**
   * The schema, such as to see what's wrong with a message on the dead letter queue. Leave out the message's `$name`
   * and `$version`, which a strict schema rejects.
   */
  readonly schema: StandardSchema<TInput, object>

  /**
   * Has the bus apply `schema`, which it doesn't do with a property of that name that an application adds to a
   * definition itself. As in Standard Schema, `types` is only there for the compiler.
   * @internal
   */
  readonly '~schema': { readonly types?: { readonly message: TMessage } }
}

/**
 * Anything that declares a message type, and that `handlerFor`, `startedBy` and `when` accept: a
 * message class with a static `NAME`, or a message declared with `defineCommand` or `defineEvent`
 */
export type MessageDeclaration<TMessage extends Message = Message> =
  | MessageClass<TMessage>
  // Before MessageDefinition, so TypeScript 5 and 6 infer the schema's output from a definition that an application has
  // added properties to. TypeScript 7 has an order of its own, and needs the message as a type argument there.
  | SchemaMessageDefinition<TMessage, any>
  | MessageDefinition<TMessage, any>

/**
 * The type of the messages of a message declaration, as handlers get them
 * @example
 * export const PlaceOrder = defineCommand('@my-org/orders/place-order')<{ orderId: string }>()
 * export type PlaceOrder = MessageOf<typeof PlaceOrder>
 */
export type MessageOf<TDeclaration extends MessageDeclaration<any>> =
  TDeclaration extends MessageClass<infer TMessage>
    ? TMessage
    : TDeclaration extends SchemaMessageDefinition<infer TMessage, any>
      ? TMessage
      : TDeclaration extends MessageDefinition<infer TMessage, any>
        ? TMessage
        : never

/**
 * Gets the schema the bus applies to the messages of a declaration, or `undefined` if it has none
 * @internal
 */
export const messageSchemaOf = (
  declaration: MessageDeclaration<any>
): StandardSchema<any, object> | undefined =>
  '~schema' in declaration && declaration['~schema']
    ? declaration.schema
    : undefined
