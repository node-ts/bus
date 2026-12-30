import { Message } from '@node-ts/bus-messages'
import {
  ClaimOutgoingMessagesOptions,
  OutgoingMessage
} from '../outgoing-message'
import { InMemoryPersistence } from '../workflow'

/**
 * Creates a stored send, publish or reply that's due
 */
export const createStoredMessage = (
  id: string,
  message: Message,
  options: Partial<OutgoingMessage> = {}
): OutgoingMessage => ({
  id,
  kind: 'send',
  message: { ...message },
  attributes: { messageId: id, attributes: {}, stickyAttributes: {} },
  headers: {},
  dueAt: new Date(),
  ...options
})

/**
 * An in-memory persistence whose leases are short, so a message that failed is soon tried again
 */
export class ShortLeasePersistence extends InMemoryPersistence {
  constructor(private readonly leaseMs = 50) {
    super()
  }

  override async claimDueOutgoingMessages(
    options: ClaimOutgoingMessagesOptions
  ): Promise<OutgoingMessage[]> {
    return super.claimDueOutgoingMessages({
      ...options,
      leaseMs: this.leaseMs,
      maxLeaseMs: this.leaseMs
    })
  }
}
