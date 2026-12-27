import { Logger } from '../logger'
import { OutgoingMessage, OutgoingMessageClaim } from '../outgoing-message'
import { DelayedDelivery } from '../outgoing-message/delayed-delivery'
import { DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS } from '../outgoing-message/outgoing-message-dispatcher'
import { TransportSender } from '../outgoing-message/transport-sender'
import { serializeError } from '../util'
import { OutboxPersistence } from './outbox-persistence'
import { OutboxedMessage } from './outboxed-message'

/**
 * An outgoing message that's been committed to the store in an outbox's transaction, and the message as it was
 * buffered
 */
export interface CommittedMessage {
  outboxedMessage: OutboxedMessage
  outgoingMessage: OutgoingMessage
}

/**
 * How many messages an outbox sends to the transport at once
 */
const OUTBOX_SEND_CONCURRENCY = 10

/**
 * Sends what an outbox just committed to the store, while this process holds its lease
 */
export class CommittedMessageSender {
  constructor(
    private readonly store: OutboxPersistence,
    private readonly transportSender: Pick<
      TransportSender,
      'dispatchToTransport'
    >,
    private readonly delayedDelivery: Pick<DelayedDelivery, 'released'>,
    private readonly logger: Logger
  ) {}

  /**
   * Sends messages committed to the store, a few at a time, and deletes them once they're sent. Once one fails or
   * times out, or the lease is nearly over, the rest are left in the store and released, so that the dispatcher of a
   * started bus that uses the persistence sends them on its next check. One that timed out keeps its lease, since it
   * may still be sent: it's deleted if it is, and otherwise sent again once the lease ends. It never throws, since the
   * messages are already committed.
   * @param sendBefore when, by this process' clock, no more sends start
   */
  async send(committed: CommittedMessage[], sendBefore: number): Promise<void> {
    if (committed.length === 0) {
      return
    }
    const isReply = ({ outgoingMessage }: CommittedMessage) =>
      outgoingMessage.kind === 'reply'
    const timedOutIds: string[] = []
    const notSent: OutgoingMessageClaim[] = []
    let sendError: unknown
    const sendAndDelete = async (toSend: CommittedMessage[]) => {
      const sentIds: string[] = []
      // A pool of workers, so that a large number of messages doesn't blow out heap usage
      const workers = new Array(
        Math.min(toSend.length, OUTBOX_SEND_CONCURRENCY)
      )
        .fill(undefined)
        .map(async () => {
          while (true) {
            const next = toSend.shift()
            if (next === undefined) {
              break
            }
            const { outboxedMessage, outgoingMessage } = next
            if (sendError !== undefined || Date.now() > sendBefore) {
              notSent.push({ id: outgoingMessage.id, attempts: 0 })
              continue
            }
            try {
              // The outgoing middleware already ran when the message was sent, so it isn't run again. It's sent in the
              // async context it was sent in, so tracing spans started around next() are active. Its dispatched promise
              // settled at the commit, since the dispatcher sends it if this fails.
              const sent = await outboxedMessage.runInSendContext(async () =>
                this.dispatchWithTimeout(outboxedMessage, async () =>
                  this.deleteSentFromOutbox([outgoingMessage.id])
                )
              )
              if (sent) {
                sentIds.push(outgoingMessage.id)
              } else {
                timedOutIds.push(outgoingMessage.id)
                // Only logged, so it doesn't need an error class
                sendError ??= {
                  message: `Sending the message took longer than ${DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS.sendTimeoutMs}ms`
                }
              }
            } catch (error) {
              sendError ??= error
              notSent.push({ id: outgoingMessage.id, attempts: 0 })
            }
          }
        })
      await Promise.all(workers)
      await this.deleteSentFromOutbox(sentIds)
    }
    // Replies go last, so one to an address that fails or hangs doesn't hold back the other messages. Those are deleted
    // first, so they aren't sent again if the process stops while a reply hangs.
    await sendAndDelete(committed.filter(message => !isReply(message)))
    await sendAndDelete(committed.filter(isReply))
    if (notSent.length === 0 && timedOutIds.length === 0) {
      return
    }
    this.logger.warn(
      'Messages were committed to the outbox but not sent straight away. They stay in the outbox, and a started bus that uses the same persistence sends them.',
      {
        numMessages: notSent.length + timedOutIds.length,
        timedOutIds,
        error: serializeError(sendError)
      }
    )
    if (notSent.length === 0) {
      return
    }
    try {
      // They've never been claimed, so releasing them with no attempts makes them claimable straight away
      await this.store.releaseOutgoingMessages(notSent)
      this.delayedDelivery.released()
    } catch (error) {
      this.logger.debug(
        'Failed to release messages that were not sent from the outbox. They will be claimable when their lease ends.',
        { numMessages: notSent.length, error: serializeError(error) }
      )
    }
  }

  /**
   * Deletes messages committed to the store that were sent. It never throws.
   */
  private async deleteSentFromOutbox(ids: string[]): Promise<void> {
    if (ids.length === 0) {
      return
    }
    try {
      await this.store.deleteOutgoingMessages(ids)
    } catch (error) {
      this.logger.error(
        'Failed to delete messages from the outbox once they were sent. They will be sent again when their lease ends.',
        { numMessages: ids.length, error: serializeError(error) }
      )
    }
  }

  /**
   * Sends a message to the transport, giving up waiting after the dispatcher's `sendTimeoutMs`
   * @param onSentLate called if it's sent after that. It must not throw.
   * @returns true if it was sent, or false if it took too long, in which case it may still be sent
   * @throws the transport's error if it failed in time
   */
  private async dispatchWithTimeout(
    outboxedMessage: OutboxedMessage,
    onSentLate: () => Promise<void>
  ): Promise<boolean> {
    const { sendTimeoutMs } = DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS
    let timeout: NodeJS.Timeout | undefined
    const timedOut = new Promise<false>(resolve => {
      timeout = setTimeout(() => resolve(false), sendTimeoutMs)
    })
    // race() handles a rejection that comes after the timeout, so it's never unhandled
    const sent = this.transportSender
      .dispatchToTransport(outboxedMessage, sendTimeoutMs)
      .then(() => true)
    try {
      const isSentInTime = await Promise.race([sent, timedOut])
      if (!isSentInTime) {
        // Not awaited, since the message being handled doesn't wait for it. If the bus is disposed first, the message
        // may stay stored, and is sent again. A failure was already handled as a timeout.
        void sent.then(onSentLate, () => undefined)
      }
      return isSentInTime
    } finally {
      clearTimeout(timeout)
    }
  }
}
