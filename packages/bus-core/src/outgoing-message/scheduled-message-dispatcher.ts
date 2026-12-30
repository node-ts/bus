import throat from 'throat'
import { ConnectionHealth } from '../health'
import { Logger } from '../logger'
import { MessageNotSendable } from '../transport/error'
import { serializeError } from '../util'
import { isInstanceOf } from '../util/error-text'
import { DispatchLoop } from './dispatch-loop'
import { FailureLog } from './failure-log'
import { OutgoingMessage } from './outgoing-message'
import { OutgoingMessageDispatcher } from './outgoing-message-dispatcher'
import {
  DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS,
  OutgoingMessageDispatcherOptions
} from './outgoing-message-dispatcher-options'
import { OutgoingMessageStore } from './outgoing-message-store'
import { RefusalRecorder } from './refusal-recorder'
import {
  OutgoingMessageSender,
  SEND_CONCURRENCY,
  StoredMessageSender
} from './stored-message-sender'

const SENDS_KIND = 'scheduled messages'

/**
 * The most messages a probe sends while sending is paused, so it can't flood a broker that's down, or hold up
 * `stop()`
 */
const PROBE_SENDS = 3

/**
 * Whether a claimed message has been claimed before, so it has failed to send at least once, or its sender stopped
 */
const hasFailedBefore = (outgoingMessage: OutgoingMessage): boolean =>
  (outgoingMessage.attempts ?? 1) > 1

/**
 * Whether a send failed because of the message itself, which says nothing about whether the broker is working
 */
const isNotSendable = (error: unknown): boolean =>
  isInstanceOf(error, MessageNotSendable)

/**
 * Sends the sends and publishes in a store once they're due.
 *
 * They're claimed in batches. When one message fails to send, or times out, the next message sent tells a message the
 * broker rejects, such as one that's too large, from a broker that's down. If the next one is sent, only the failed
 * message is held back: it keeps its lease and is retried when the lease ends, and the rest carry on. If two messages
 * fail in a row, it's a circuit breaker and sending pauses: no more sends start, the claimed messages that weren't
 * tried are released, and nothing more is claimed. After `pauseMs`, doubling up to `maxPauseMs` while the broker keeps
 * failing, it claims and sends one due message as a probe, and resumes once one is sent. A broker that's down or
 * refusing credentials pauses scheduled sends until it's fixed. A store that can't be read pauses them for as long, and
 * the first claim that works resumes them, even if nothing is due. A message the transport
 * reports the broker always refuses (`MessageNotSendable`) is only held back: it never pauses sending, or counts as a
 * probe, however many there are, since the sender of a request can cause them.
 */
export class ScheduledMessageDispatcher implements OutgoingMessageDispatcher {
  private readonly loop: DispatchLoop
  private readonly sender: StoredMessageSender
  /**
   * The message that failed last, until another is sent. A different message failing next pauses sending.
   */
  private lastFailedMessageId: string | undefined
  /**
   * When a send last failed, other than because of its message
   */
  private lastSendFailedAt = -Infinity
  /**
   * Messages the transport can't send. They're kept and retried when their leases end, since another bus that shares
   * the store, or this one once it's configured differently, may have a higher limit.
   */
  private readonly notSendable: FailureLog

  /**
   * @param store where the messages are stored
   * @param sendMessage sends one stored message on the transport
   * @param logger the logger of the bus that runs the dispatcher
   * @param options how the dispatcher paces itself
   * @param refusals counts the messages the transport refuses, if the bus parks them
   */
  constructor(
    private readonly store: OutgoingMessageStore,
    sendMessage: OutgoingMessageSender,
    private readonly logger: Logger,
    private readonly options: OutgoingMessageDispatcherOptions = DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS,
    refusals?: RefusalRecorder
  ) {
    this.loop = new DispatchLoop(
      async () => this.dispatchDueMessages(),
      logger,
      SENDS_KIND,
      options
    )
    this.sender = new StoredMessageSender(
      store,
      sendMessage,
      logger,
      SENDS_KIND,
      options,
      refusals
    )
    this.notSendable = new FailureLog(options.errorLogIntervalMs, context =>
      logger.error(
        "Failed to send stored messages, because this bus' transport can't send them. They're kept, and each is retried when its lease ends. Raise the limit in the configuration of this bus' transport if the broker allows it, or delete the messages from the store. This is the latest one.",
        context
      )
    )
  }

  /**
   * Whether messages can be claimed from the store
   */
  get claims(): ConnectionHealth {
    return this.loop.claims.health
  }

  /**
   * Whether what's claimed can be sent. While failed sends pause it, only a message that's sent ends the pause, and there
   * may be none due once the broker works again. So the pause only counts for as long as a message that failed can take to
   * be tried again.
   */
  get sends(): ConnectionHealth {
    const { maxLeaseMs, maxPauseMs } = this.options
    return this.loop.isPausedBySends &&
      Date.now() - this.lastSendFailedAt < maxLeaseMs + maxPauseMs
      ? {
          status: 'down',
          since: this.loop.pausedSince,
          reason: 'Stored messages could not be sent, so sending them is paused'
        }
      : { status: 'up' }
  }

  start(): void {
    this.loop.start()
  }

  async stop(): Promise<void> {
    if (!this.loop.isRunning) {
      return
    }
    await this.loop.stop()
    await this.sender.finish()
  }

  scheduled(dueAt: Date): void {
    this.loop.scheduled(dueAt)
  }

  /**
   * Sends the messages that are due, a batch at a time, until none are left, sending pauses or the dispatcher is
   * stopped. While failed sends have paused it, it sends one due message as a probe instead, and carries on if that's
   * sent.
   * It never throws, and returns once every send it started has finished.
   */
  async dispatchDueMessages(): Promise<void> {
    if (this.loop.isPausedBySends) {
      await this.probe()
    }
    // Runs at least once, so it can be called without starting the dispatcher
    while (!this.loop.isPausedBySends) {
      const claimedAt = Date.now()
      const claimed = await this.claim(this.options.claimLimit)
      if (!claimed || claimed.length === 0) {
        return
      }
      await this.sendBatch(claimed, claimedAt)
      if (claimed.length < this.options.claimLimit || !this.loop.isRunning) {
        return
      }
    }
  }

  /**
   * Claims and sends one due message at a time to see whether sending works again, and resumes once one is sent.
   * It tries up to `PROBE_SENDS` messages, since one may be a message the broker always rejects, and stops at two
   * that hadn't failed before. If they all fail, the pause gets longer. Messages that fail with `MessageNotSendable`
   * aren't counted, so any number of them can't keep sending paused.
   */
  private async probe(): Promise<void> {
    let sawFailure = false
    let freshFailures = 0
    let sends = 0
    while (sends < PROBE_SENDS) {
      if (this.loop.isStopping) {
        return
      }
      const claimed = await this.claim(1)
      if (!claimed) {
        return
      }
      if (claimed.length === 0) {
        // Nothing more to try. Messages that failed before say nothing about the broker, so only fresh failures
        // make the pause longer.
        if (freshFailures > 0) {
          this.loop.pauseLonger()
        }
        return
      }
      const [outgoingMessage] = claimed
      const result = await this.sender.send(outgoingMessage)
      if (result.sent) {
        this.resume()
        return
      }
      if (isNotSendable(result.error)) {
        this.notSendable.failed(result.error, outgoingMessage)
        continue
      }
      sends++
      sawFailure = true
      this.lastSendFailedAt = Date.now()
      this.loop.logWhilePaused('Sending a scheduled message failed again', {
        messageId: outgoingMessage.id,
        attempts: outgoingMessage.attempts,
        error: serializeError(result.error)
      })
      if (!hasFailedBefore(outgoingMessage) && ++freshFailures === 2) {
        break
      }
    }
    if (sawFailure) {
      this.loop.pauseLonger()
    }
  }

  /**
   * Sends claimed messages, a few at a time, until they're all sent or sending pauses
   */
  private async sendBatch(
    claimed: OutgoingMessage[],
    claimedAt: number
  ): Promise<void> {
    const sendBefore = this.sender.sendBefore(claimedAt)
    const throttle = throat(SEND_CONCURRENCY)
    const notTried: OutgoingMessage[] = []
    // Every send handles its own failure, so this waits for all of them, even when sending pauses part way
    await Promise.all(
      claimed.map(async outgoingMessage =>
        throttle(async () => {
          if (
            this.loop.isPaused ||
            this.loop.isStopping ||
            Date.now() > sendBefore
          ) {
            notTried.push(outgoingMessage)
            return
          }
          const result = await this.sender.send(outgoingMessage)
          if (result.sent) {
            this.lastFailedMessageId = undefined
          } else {
            this.failed(result.error, outgoingMessage)
          }
        })
      )
    )
    await this.sender.release(notTried)
  }

  /**
   * Handles a message that failed to send. A failure only holds that message back, and the next message sent shows
   * whether it was only that message. A different message failing for the first time before another is sent pauses
   * sending, while a message that has failed before, such as one the broker always rejects, never does.
   */
  private failed(error: unknown, outgoingMessage: OutgoingMessage): void {
    if (isNotSendable(error)) {
      this.notSendable.failed(error, outgoingMessage)
      return
    }
    this.lastSendFailedAt = Date.now()
    if (this.loop.isPaused) {
      this.loop.logWhilePaused(
        'Sending a scheduled message failed while paused',
        { messageId: outgoingMessage.id, error: serializeError(error) }
      )
      return
    }
    if (hasFailedBefore(outgoingMessage)) {
      // A message the broker keeps rejecting says nothing about the broker, so it never pauses sending
      this.logger.warn(
        'Failed to send a scheduled message again. It will be retried when its lease ends.',
        {
          messageId: outgoingMessage.id,
          attempts: outgoingMessage.attempts,
          error: serializeError(error)
        }
      )
      return
    }
    const isAnotherFailure =
      this.lastFailedMessageId !== undefined &&
      this.lastFailedMessageId !== outgoingMessage.id
    if (isAnotherFailure) {
      this.loop.pause(
        'Paused sending scheduled messages, because one failed to send. Nothing is dropped: sending resumes once a probe succeeds, and this message is retried when its lease ends.',
        error,
        outgoingMessage
      )
      return
    }
    this.lastFailedMessageId = outgoingMessage.id
    this.logger.warn(
      'Failed to send a scheduled message. It will be retried when its lease ends, and the next message sent shows whether only this one is rejected.',
      {
        messageId: outgoingMessage.id,
        attempts: outgoingMessage.attempts,
        error: serializeError(error)
      }
    )
  }

  private resume(): void {
    this.lastFailedMessageId = undefined
    this.loop.resume()
  }

  /**
   * Claims due messages, pausing sending if the store can't be read
   * @returns the claimed messages, or `undefined` if the store failed
   */
  private async claim(limit: number): Promise<OutgoingMessage[] | undefined> {
    const { leaseMs, maxLeaseMs } = this.options
    return this.loop.claim(async () =>
      this.store.claimDueOutgoingMessages({
        replies: false,
        limit,
        leaseMs,
        maxLeaseMs
      })
    )
  }
}
