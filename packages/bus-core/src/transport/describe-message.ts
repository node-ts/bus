import { Message } from '@node-ts/bus-messages'
import { TransportMessage } from './transport-message'

/**
 * Names a received message in a log. Logs never hold what's in a message, or the attributes and return address its
 * sender chose.
 * @returns its name, which one from a custom transport may not have, and its id
 */
export const describeMessage = ({
  domainMessage,
  attributes
}: Pick<TransportMessage<unknown>, 'domainMessage' | 'attributes'>): {
  messageName: string | undefined
  messageId: string | undefined
} => ({
  messageName: (domainMessage as Message | null | undefined)?.$name,
  messageId: attributes.messageId
})
