import { Logger } from '../logger'
import { serializeError } from '../util'
import { settleWithin } from '../util/settle-within'
import { OutgoingMessage } from './outgoing-message'
import type { OutgoingMessageDispatcherOptions } from './outgoing-message-dispatcher-options'
import type { OutgoingMessageStore } from './outgoing-message-store'
import type { RefusalRecorder } from './refusal-recorder'

/**
 * How many claimed messages a dispatcher sends at once
 */
export const SEND_CONCURRENCY = 10

/**
 * Sends one stored message on the transport
 * @param outgoingMessage the message to send
 * @param timeoutMs how long the dispatcher waits for it, after which the message is sent again later
 */
export type OutgoingMessageSender = (
  outgoingMessage: OutgoingMessage,
  timeoutMs: number
) => Promise<void>

export type SendResult = { sent: true } | { sent: false; error: unknown }

/**
 * Sends messages claimed from a store, each with a time limit. It deletes a message once it's sent, even if that's
 * after the time limit, and never otherwise. A message that fails keeps its lease, so it's claimed again when that ends,
 * unless the transport has refused it so often that it's parked.
 */
export class StoredMessageSender {
  /**
   * Sends that timed out but haven't finished, which `finish()` waits for
   */
  private readonly lateSends = new Set<Promise<unknown>>()

  /**
   * @param sendsKind what it sends, as its logs name them
   * @param refusals counts the messages the transport refuses, if the bus parks them
   */
  constructor(
    private readonly store: OutgoingMessageStore,
    private readonly sendMessage: OutgoingMessageSender,
    private readonly logger: Logger,
    private readonly sendsKind: string,
    private readonly options: Pick<
      OutgoingMessageDispatcherOptions,
      'leaseMs' | 'sendTimeoutMs'
    >,
    private readonly refusals: RefusalRecorder | undefined
  ) {}

  /**
   * When, by this process' clock, messages claimed at a time can no longer start to be sent, since a send could then
   * outlive their lease
   */
  sendBefore(claimedAt: number): number {
    return claimedAt + this.options.leaseMs - this.options.sendTimeoutMs
  }

  /**
   * Sends one message and deletes it once it's sent. It never throws.
   */
  async send(outgoingMessage: OutgoingMessage): Promise<SendResult> {
    const { sendTimeoutMs } = this.options
    let sending: Promise<void> | undefined
    try {
      const { inTime } = await settleWithin(async () => {
        sending = this.sendMessage(outgoingMessage, sendTimeoutMs)
        return sending
      }, sendTimeoutMs)
      if (!inTime) {
        this.trackLateSend(outgoingMessage, sending!)
        return {
          sent: false,
          // Only logged, so it doesn't need an error class
          error: {
            message: `Sending the message took longer than ${sendTimeoutMs}ms`
          }
        }
      }
    } catch (error) {
      this.refusals?.failed(error, outgoingMessage)
      return { sent: false, error }
    }
    await this.deleteSent(outgoingMessage)
    return { sent: true }
  }

  /**
   * Makes claimed messages that weren't tried claimable again straight away. It never throws.
   */
  async release(notTried: OutgoingMessage[]): Promise<void> {
    if (notTried.length === 0) {
      return
    }
    try {
      await this.store.releaseOutgoingMessages(
        notTried.map(({ id, attempts }) => ({ id, attempts: attempts ?? 1 }))
      )
    } catch (error) {
      this.logger.debug(
        `Failed to release ${this.sendsKind} that were not tried. They will be claimable when their lease ends.`,
        { numMessages: notTried.length, error: serializeError(error) }
      )
    }
  }

  /**
   * Waits for what sends leave behind, so the transport and store aren't closed under it: up to `sendTimeoutMs` for
   * sends that timed out to finish, and those sent to be deleted, and for refusals that are being recorded
   */
  async finish(): Promise<void> {
    if (this.lateSends.size > 0) {
      await settleWithin(
        async () => Promise.all(this.lateSends),
        this.options.sendTimeoutMs
      )
    }
    await this.refusals?.finish()
  }

  /**
   * Keeps a send that timed out until it finishes. If the message is sent after all, it's deleted, or one that always
   * takes too long would be sent again each time its lease ends. That's right even if another process has claimed it by
   * then, and if the store was disposed first, the failed delete is only logged.
   */
  private trackLateSend(
    outgoingMessage: OutgoingMessage,
    sending: Promise<void>
  ): void {
    const tracked: Promise<void> = sending
      .then(
        async () => this.deleteSent(outgoingMessage),
        // It was already handled as a failure when it timed out
        () => undefined
      )
      .then(() => {
        this.lateSends.delete(tracked)
      })
    this.lateSends.add(tracked)
  }

  /**
   * Deletes a message that was sent. It never throws.
   */
  private async deleteSent(outgoingMessage: OutgoingMessage): Promise<void> {
    try {
      await this.store.deleteOutgoingMessages([outgoingMessage.id])
    } catch (error) {
      this.logger.error(
        'Failed to delete a stored message that was sent. It will be sent again when its lease ends.',
        { messageId: outgoingMessage.id, error: serializeError(error) }
      )
    }
  }
}
