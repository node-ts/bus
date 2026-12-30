import { ConnectionHealth } from '../health'
import { Logger } from '../logger'
import { ReturnAddressInvalid } from '../transport/error'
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

const SENDS_KIND = 'stored replies'

/**
 * Sends the replies in a store once they're due.
 *
 * Replies go to an address chosen by whoever sent the request, so a failure can't be told from an outage and never
 * pauses them. One is only claimed when it can be sent at once: each send that finishes has the store checked for
 * more, so replies that hang don't hold leases on others that wait behind them. A reply that fails keeps its lease and
 * is retried when the lease ends. Failures are logged together, at most once per `errorLogIntervalMs`, as a warning, or
 * separately as an error for addresses the transport doesn't send to (`ReturnAddressInvalid`). Only a failed claim
 * pauses replies, and the first claim that works resumes them.
 */
export class ReplyDispatcher implements OutgoingMessageDispatcher {
  private readonly loop: DispatchLoop
  private readonly sender: StoredMessageSender
  /**
   * The replies being sent, up to `SEND_CONCURRENCY`, which `stop()` waits for
   */
  private readonly beingSent = new Set<Promise<void>>()
  private readonly failures: FailureLog
  /**
   * Kept apart from the other failures, so neither kind stops the other from being logged
   */
  private readonly invalidAddresses: FailureLog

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
    logger: Logger,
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
    this.failures = new FailureLog(options.errorLogIntervalMs, context =>
      logger.warn(
        "Failed to send stored replies. They're kept, and each is retried when its lease ends. This is the latest one.",
        context
      )
    )
    this.invalidAddresses = new FailureLog(
      options.errorLogIntervalMs,
      context =>
        logger.error(
          "Failed to send stored replies, because this bus' transport doesn't send to their addresses. They're kept, and each is retried when its lease ends. Fix the configuration of this bus' transport, or delete the replies from the store. This is the latest one.",
          context
        )
    )
  }

  /**
   * Whether replies can be claimed from the store. Whether they can be sent says nothing, since requesters choose their
   * addresses.
   */
  get claims(): ConnectionHealth {
    return this.loop.claims.health
  }

  start(): void {
    this.loop.start()
  }

  async stop(): Promise<void> {
    if (!this.loop.isRunning) {
      return
    }
    await this.loop.stop()
    await Promise.all(this.beingSent)
    await this.sender.finish()
  }

  scheduled(dueAt: Date): void {
    this.loop.scheduled(dueAt)
  }

  /**
   * Claims as many due replies as there are sends free, and starts sending them, until none are due or no send is
   * free. It doesn't wait for them to be sent, so one that hangs only takes up its own send. While replies are paused,
   * the claim is the probe: they resume if it works, even if it returns nothing.
   */
  async dispatchDueMessages(): Promise<void> {
    while (!this.loop.isStopping && this.beingSent.size < SEND_CONCURRENCY) {
      const limit = SEND_CONCURRENCY - this.beingSent.size
      const claimedAt = Date.now()
      const claimed = await this.claim(limit)
      if (!claimed) {
        return
      }
      if (
        this.loop.isStopping ||
        Date.now() > this.sender.sendBefore(claimedAt)
      ) {
        await this.sender.release(claimed)
        return
      }
      claimed.forEach(reply => this.startSending(reply))
      if (claimed.length < limit) {
        return
      }
    }
  }

  /**
   * Sends a claimed reply without waiting for it, and has the store checked for more once it's done
   */
  private startSending(reply: OutgoingMessage): void {
    const sending = this.sender.send(reply).then(result => {
      this.beingSent.delete(sending)
      if (!result.sent) {
        this.failed(result.error, reply)
      }
      this.scheduled(new Date())
    })
    this.beingSent.add(sending)
  }

  /**
   * Handles a reply that failed to send, which is retried when its lease ends. Anyone who sends requests can make
   * their replies fail, so failures are logged at most once per `errorLogIntervalMs`, with how many there were. One
   * whose address the transport doesn't send to is kept too, since another bus that shares the store, or this one
   * once its transport is configured differently, may send to that address.
   */
  private failed(error: unknown, reply: OutgoingMessage): void {
    const log = isInstanceOf(error, ReturnAddressInvalid)
      ? this.invalidAddresses
      : this.failures
    log.failed(error, reply)
  }

  /**
   * Claims due replies, pausing them if the store can't be read
   * @returns the claimed replies, or `undefined` if the store failed
   */
  private async claim(limit: number): Promise<OutgoingMessage[] | undefined> {
    const { leaseMs, maxLeaseMs } = this.options
    return this.loop.claim(async () =>
      this.store.claimDueOutgoingMessages({
        replies: true,
        limit,
        leaseMs,
        maxLeaseMs
      })
    )
  }
}
