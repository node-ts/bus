import { TransportMessage } from '../transport'

/**
 * What a receiver can do with the messages of a received batch that were handled, once the whole batch has been.
 */
export interface ReceivedBatch<
  TTransportMessage extends TransportMessage<unknown> =
    TransportMessage<unknown>
> {
  /**
   * The messages that were handled, in the order they were received. They're still on the queue. Messages that failed,
   * and those already moved to the dead letter queue, aren't included.
   */
  handled: TTransportMessage[]

  /**
   * Deletes messages from the bus' transport, for a host that's about to retry the whole batch and won't delete them
   * itself. It never rejects: a message that can't be deleted is logged, and the host delivers it again.
   *
   * @param messages Which of the `handled` messages to delete
   */
  deleteMessages(messages: TTransportMessage[]): Promise<void>
}
