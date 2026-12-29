import { Message, SchemaMessageDefinition } from '@node-ts/bus-messages'
import { applyMessageSchema } from '../serialization/apply-message-schema'

/**
 * Creates a message that's declared with a schema as its handlers get it, to call a handler with in a test. The
 * definition itself creates the message as it's sent, before the schema has transformed it.
 * @param definition what `defineCommand` or `defineEvent` returned for the schema
 * @param data the fields of the message, as the schema takes them. It can be left out when the message has no required
 * fields.
 * @returns the output of the schema, with the message's `$name` and `$version`
 * @throws MessageSchemaMismatch if the fields don't match the schema
 * @example
 * const order = receivedMessage(PlaceOrder, { orderId: '1', placedAt: '2026-01-01T00:00:00Z' })
 * await placeOrderHandler.messageHandler(order, messageAttributes(), handlerContext())
 */
export const receivedMessage = <
  TMessage extends Message,
  TInput extends object
>(
  definition: SchemaMessageDefinition<TMessage, TInput>,
  ...data: {} extends TInput ? [data?: TInput] : [data: TInput]
): TMessage =>
  applyMessageSchema(definition.schema, definition(...data)) as TMessage
