import { applySchema, Message, StandardSchema } from '@node-ts/bus-messages'
import { ReceivedMessageSchemaMismatch } from './error'

/**
 * Marks the output of a schema, so the bus can refuse to send it. It isn't enumerable, so it isn't copied or compared.
 */
const SCHEMA_APPLIED = Symbol('schema applied')

/**
 * Whether a message is what `applyMessageSchema()` returned for one with a schema. A copy of it isn't recognised.
 */
export const isSchemaOutput = (message: Message): boolean =>
  Object.hasOwn(message, SCHEMA_APPLIED)

/**
 * Applies the schema a received message is declared with. It isn't exported from the package: the bus and the test
 * helpers share it.
 * @param schema the schema, or `undefined` for a message without one, which is returned as it is
 * @param message the message as it was received, which isn't changed
 * @returns the message its handlers get
 * @throws ReceivedMessageSchemaMismatch if the message doesn't match
 */
export const applyMessageSchema = (
  schema: StandardSchema<any, object> | undefined,
  message: Message
): Message => {
  if (!schema) {
    return message
  }
  const applied = applySchema(schema, message)
  if ('mismatch' in applied) {
    throw new ReceivedMessageSchemaMismatch(message.$name, applied.mismatch)
  }
  return Object.defineProperty(applied.output, SCHEMA_APPLIED, {
    value: true
  }) as Message
}
