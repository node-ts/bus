import { Message } from '@node-ts/bus-messages'
import { isSchemaOutput } from '../serialization/apply-message-schema'
import { ReceivedMessageNotSendable } from './error'

/**
 * Checks that an outgoing message isn't the output of a schema, the same way for the bus and the fake contexts of the
 * test helpers. Its receiver would apply the schema to it again. Internal: it isn't exported from the package.
 * @param message the message being sent, published or replied with
 * @throws ReceivedMessageNotSendable if it's a message with a schema, as a handler received it
 */
export const assertNotReceived = (message: Message): void => {
  if (isSchemaOutput(message)) {
    throw new ReceivedMessageNotSendable(message.$name)
  }
}
