import { Message } from '@node-ts/bus-messages'
import throat from 'throat'
import { Logger } from '../logger'
import { MessageNotSendable, ReturnAddressInvalid } from '../transport/error'
import { serializeError } from '../util'
import { isInstanceOf } from '../util/error-text'
import type { Persistence } from '../workflow/persistence'
import { OutgoingMessage } from './outgoing-message'
import { OutgoingMessageClaim } from './outgoing-message-claim'

/**
 * How the dispatcher paces itself. Every bus uses the defaults; tests shorten them.
 */
export interface OutgoingMessageDispatcherOptions {
  /**
   * How often the store is checked for messages that are due
   */
  pollIntervalMs: number
  /**
   * How long a message claimed for the first time is held for this dispatcher. Each later claim holds it for this
   * times the number of times it's been claimed, up to `maxLeaseMs`, so a message the broker keeps rejecting is
   * retried less often without holding up the others.
   */
  leaseMs: number
  /**
   * The longest a claimed message is held, which is the longest a message the broker rejects waits between tries
   */
  maxLeaseMs: number
  /**
   * The most messages claimed at a time
   */
  claimLimit: number
  /**
   * How long one send may take before it counts as failed. A claimed message is only sent while at least this long
   * is left on its lease, so a slow or hung send can't outlive the lease and be sent by another process too.
   */
  sendTimeoutMs: number
  /**
   * How long sending is paused after a send or a read of the store fails, before one due message is sent to see if
   * the broker and store are working again. It doubles after each probe that fails, up to `maxPauseMs`.
   */
  pauseMs: number
  /**
   * The longest sending is paused between probes
   */
  maxPauseMs: number
  /**
   * How often a probe that fails is logged while sending stays paused
   */
  errorLogIntervalMs: number
}

export const DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS: OutgoingMessageDispatcherOptions =
  Object.freeze({
    pollIntervalMs: 1_000,
    leaseMs: 30_000,
    maxLeaseMs: 5 * 60_000,
    claimLimit: 100,
    sendTimeoutMs: 10_000,
    pauseMs: 1_000,
    maxPauseMs: 60_000,
    errorLogIntervalMs: 60_000
  })

/**
 * The most messages a probe sends while sending is paused, so it can't flood a broker that's down, or hold up
 * `stop()`
 */
const PROBE_SENDS = 3

/**
 * How many claimed messages are sent at once. Replies are only claimed when they can be sent, so it's also the most
 * replies claimed at a time.
 */
const SEND_CONCURRENCY = 10

/**
 * A persistence that stores messages to send later
 */
export type OutgoingMessageStore = Required<
  Pick<
    Persistence,
    | 'storeOutgoingMessages'
    | 'claimDueOutgoingMessages'
    | 'deleteOutgoingMessages'
    | 'releaseOutgoingMessages'
  >
>

/**
 * Sends one stored message on the transport
 * @param outgoingMessage the message to send
 * @param timeoutMs how long the dispatcher waits for it, after which the message is sent again later
 */
export type OutgoingMessageSender = (
  outgoingMessage: OutgoingMessage,
  timeoutMs: number
) => Promise<void>

/**
 * Whether a persistence can store messages to send later
 */
export const isOutgoingMessageStore = (
  persistence: Persistence
): persistence is Persistence & OutgoingMessageStore =>
  typeof persistence.storeOutgoingMessages === 'function' &&
  typeof persistence.claimDueOutgoingMessages === 'function' &&
  typeof persistence.deleteOutgoingMessages === 'function' &&
  typeof persistence.releaseOutgoingMessages === 'function'

/**
 * Whether a claimed message has been claimed before, so it has failed to send at least once, or its sender stopped
 */
const hasFailedBefore = (outgoingMessage: OutgoingMessage): boolean =>
  (outgoingMessage.attempts ?? 1) > 1

/**
 * What identifies the claim that returned a message, to release it
 */
const toClaim = ({ id, attempts }: OutgoingMessage): OutgoingMessageClaim => ({
  id,
  attempts: attempts ?? 1
})

type SendResult = { sent: true } | { sent: false; error: unknown }

/**
 * Whether a send failed because of the message itself, which says nothing about whether the broker is working
 */
const isNotSendable = (error: unknown): boolean =>
  isInstanceOf(error, MessageNotSendable)

/**
 * When a kind of failure was last logged, and how many there have been since
 */
interface FailureLog {
  lastLoggedAt: number
  failuresSinceLastLog: number
}

/**
 * Upkeep of the store that the dispatcher runs on a timer of its own, such as removing old inbox records, so it never
 * delays sending
 */
export interface PeriodicTask {
  /**
   * Names the task in logs
   */
  name: string
  /**
   * How long after the task last finished it runs again
   */
  intervalMs: number
  /**
   * Up to this long is added at random to each wait, including the wait for the first run after the dispatcher
   * starts, so processes started together don't run it at once
   */
  jitterMs: number
  /**
   * Does the task. If it throws, the error is logged and it runs again after `intervalMs`.
   * @param signal aborted when the dispatcher stops. `stop()` waits for the task, so stop at the next chance, such
   * as between batches.
   */
  run: (signal: AbortSignal) => Promise<void>
}

/**
 * Sends the messages in a store once they're due. Each started bus runs two on the same store: one for sends and
 * publishes, and one for replies (`replies`). Each only claims its own kind, so replies to addresses that don't work
 * never hold up, or pause, anything else. It checks the store every `pollIntervalMs`, and sooner when this process
 * stores a message that's due before then.
 *
 * Messages are claimed with a lease, so several processes that share a store send each message once. A message is
 * only ever deleted once it's sent, even if that's after its send timed out, so delivery is at least once and nothing
 * is dropped.
 *
 * **Sends and publishes** are claimed in batches. When one message fails to send, or times out, the next message sent
 * tells a message the broker rejects, such as one that's too large, from a broker that's down. If the next one is
 * sent, only the failed message is held back: it keeps its lease and is retried when the lease ends, and the rest
 * carry on. If two messages fail in a row, or the store can't be read, it's a circuit breaker and sending pauses: no
 * more sends start, the claimed messages that weren't tried are released, and nothing more is claimed. After
 * `pauseMs`, doubling up to `maxPauseMs` while the broker keeps failing, it claims and sends one due message as a
 * probe, and resumes once one is sent. A broker that's down or refusing credentials pauses scheduled sends until it's
 * fixed. A message the transport reports the broker always refuses (`MessageNotSendable`) is only held back: it never
 * pauses sending, or counts as a probe, however many there are, since the sender of a request can cause them.
 *
 * **Replies** go to an address chosen by whoever sent the request, so a failure can't be told from an outage and never
 * pauses them. One is only claimed when it can be sent at once: each send that finishes has the store checked for
 * more, so replies that hang don't hold leases on others that wait behind them. A reply that fails keeps its lease and
 * is retried when the lease ends. Failures are logged together, at most once per `errorLogIntervalMs`, as a warning, or
 * separately as an error for addresses the transport doesn't send to (`ReturnAddressInvalid`). Only a failed claim
 * pauses replies, and the first claim that works resumes them.
 *
 * It can also run a periodic task on a timer of its own while it runs, such as removing the inbox records a bus
 * configured with `withOutbox()` no longer needs.
 */
export class OutgoingMessageDispatcher {
  private isRunning = false
  /**
   * Set by `stop()`, so a probe or batch in progress starts no more sends
   */
  private isStopping = false
  private loop: Promise<void> | undefined
  private wakeTimer: NodeJS.Timeout | undefined
  private wakeAt = Infinity
  private wake: (() => void) | undefined
  private earliestScheduledAt = Infinity
  private isPaused = false
  private pausedAt = 0
  private pauseMs: number
  private lastErrorLoggedAt = -Infinity
  private errorsSinceLastLog = 0
  /**
   * The message that failed last, until another is sent. A different message failing next pauses sending.
   */
  private lastFailedMessageId: string | undefined
  /**
   * The replies being sent, up to `SEND_CONCURRENCY`, which `stop()` waits for
   */
  private readonly repliesBeingSent = new Set<Promise<void>>()
  private readonly replyFailures: FailureLog = {
    lastLoggedAt: -Infinity,
    failuresSinceLastLog: 0
  }
  /**
   * Kept apart from the other failures, so neither kind stops the other from being logged
   */
  private readonly invalidAddresses: FailureLog = {
    lastLoggedAt: -Infinity,
    failuresSinceLastLog: 0
  }
  /**
   * Sends and publishes that failed with `MessageNotSendable`
   */
  private readonly notSendable: FailureLog = {
    lastLoggedAt: -Infinity,
    failuresSinceLastLog: 0
  }
  /**
   * What it sends, as its logs name them
   */
  private readonly sendsKind: 'stored replies' | 'scheduled messages'
  /**
   * Sends that timed out but haven't finished, which `stop()` waits a while for
   */
  private readonly abandonedSends = new Set<Promise<unknown>>()
  private periodicTaskTimer: NodeJS.Timeout | undefined
  /**
   * The run of the periodic task in progress, which `stop()` waits for
   */
  private periodicTaskRun: Promise<void> | undefined
  /**
   * Aborted by `stop()`, so the periodic task in progress stops early
   */
  private periodicTaskAbort = new AbortController()

  /**
   * @param store where the messages are stored
   * @param sendMessage sends one stored message on the transport
   * @param logger the logger of the bus that runs the dispatcher
   * @param replies whether it sends the stored replies, rather than the sends and publishes. A bus runs one of each.
   * @param options how the dispatcher paces itself
   * @param periodicTask upkeep of the store to run on a timer while the dispatcher runs, if any
   */
  constructor(
    private readonly store: OutgoingMessageStore,
    private readonly sendMessage: OutgoingMessageSender,
    private readonly logger: Logger,
    private readonly replies: boolean,
    private readonly options: OutgoingMessageDispatcherOptions = DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS,
    private readonly periodicTask?: PeriodicTask
  ) {
    this.pauseMs = options.pauseMs
    this.sendsKind = replies ? 'stored replies' : 'scheduled messages'
  }

  /**
   * Whether sending is paused because a send or a read of the store failed
   */
  get paused(): boolean {
    return this.isPaused
  }

  /**
   * Starts checking the store for due messages. Does nothing if it's already running.
   */
  start(): void {
    if (this.isRunning) {
      return
    }
    this.isRunning = true
    this.isStopping = false
    this.loop = this.run()
    this.periodicTaskAbort = new AbortController()
    this.schedulePeriodicTask(0)
  }

  /**
   * Stops checking the store, and waits for every send that's started to finish. A send that already timed out is
   * waited for for up to another `sendTimeoutMs`.
   */
  async stop(): Promise<void> {
    if (!this.isRunning) {
      return
    }
    this.isRunning = false
    this.isStopping = true
    this.wake?.()
    clearTimeout(this.periodicTaskTimer)
    this.periodicTaskTimer = undefined
    this.periodicTaskAbort.abort()
    await this.periodicTaskRun
    await this.loop
    this.loop = undefined
    await Promise.all(this.repliesBeingSent)
    await this.waitForAbandonedSends()
  }

  /**
   * Tells the dispatcher this process stored a message, so that it's sent when it's due rather than on the next
   * check of the store. Does nothing while sending is paused.
   * @param dueAt when the stored message is due
   */
  scheduled(dueAt: Date): void {
    if (!this.isRunning || this.isPaused) {
      return
    }
    const dueAtMs = dueAt.getTime()
    if (this.wake) {
      if (dueAtMs < this.wakeAt) {
        this.setWakeTimer(dueAtMs)
      }
    } else {
      // The dispatcher is sending, so it waits for this once it's done
      this.earliestScheduledAt = Math.min(this.earliestScheduledAt, dueAtMs)
    }
  }

  /**
   * Sends the messages that are due, a batch at a time, until none are left, sending pauses or the dispatcher is
   * stopped. While sending is paused, it sends one due message as a probe instead, and carries on if that's sent.
   * It never throws, and returns once every send it started has finished, except for replies, which it leaves being
   * sent.
   */
  async dispatchDueMessages(): Promise<void> {
    if (this.replies) {
      await this.dispatchDueReplies()
      return
    }
    if (this.isPaused) {
      await this.probe()
    }
    // Runs at least once, so it can be called without starting the dispatcher
    while (!this.isPaused) {
      const claimedAt = Date.now()
      const claimed = await this.claim(this.options.claimLimit)
      if (!claimed || claimed.length === 0) {
        return
      }
      await this.sendBatch(claimed, claimedAt)
      if (claimed.length < this.options.claimLimit || !this.isRunning) {
        return
      }
    }
  }

  /**
   * Claims as many due replies as there are sends free, and starts sending them, until none are due or no send is
   * free. It doesn't wait for them to be sent, so one that hangs only takes up its own send. While replies are paused,
   * the claim is the probe: they resume if it works, even if it returns nothing.
   */
  private async dispatchDueReplies(): Promise<void> {
    while (!this.isStopping && this.repliesBeingSent.size < SEND_CONCURRENCY) {
      const limit = SEND_CONCURRENCY - this.repliesBeingSent.size
      const wasPaused = this.isPaused
      const claimedAt = Date.now()
      const claimed = await this.claim(limit)
      if (!claimed) {
        if (wasPaused) {
          this.pauseLonger()
        }
        return
      }
      if (wasPaused) {
        this.resume()
      }
      if (this.isStopping || Date.now() > this.sendBefore(claimedAt)) {
        await this.release(claimed.map(toClaim))
        return
      }
      claimed.forEach(reply => this.startSendingReply(reply))
      if (claimed.length < limit) {
        return
      }
    }
  }

  /**
   * Sends a claimed reply without waiting for it, and has the store checked for more once it's done
   */
  private startSendingReply(reply: OutgoingMessage): void {
    const sending = this.send(reply).then(result => {
      this.repliesBeingSent.delete(sending)
      if (!result.sent) {
        this.replyFailed(result.error, reply)
      }
      this.scheduled(new Date())
    })
    this.repliesBeingSent.add(sending)
  }

  /**
   * When, by this process' clock, messages claimed at a time can no longer start to be sent, since a send could then
   * outlive their lease
   */
  private sendBefore(claimedAt: number): number {
    return claimedAt + this.options.leaseMs - this.options.sendTimeoutMs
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
      if (this.isStopping) {
        return
      }
      const claimed = await this.claim(1)
      if (!claimed) {
        this.pauseLonger()
        return
      }
      if (claimed.length === 0) {
        // Nothing more to try. Messages that failed before say nothing about the broker, so only fresh failures
        // make the pause longer.
        if (freshFailures > 0) {
          this.pauseLonger()
        }
        return
      }
      const [outgoingMessage] = claimed
      const result = await this.send(outgoingMessage)
      if (result.sent) {
        this.resume()
        return
      }
      if (isNotSendable(result.error)) {
        this.logNotSendable(result.error, outgoingMessage)
        continue
      }
      sends++
      sawFailure = true
      this.logWhilePaused('Sending a scheduled message failed again', {
        messageId: outgoingMessage.id,
        attempts: outgoingMessage.attempts,
        error: serializeError(result.error)
      })
      if (!hasFailedBefore(outgoingMessage) && ++freshFailures === 2) {
        break
      }
    }
    if (sawFailure) {
      this.pauseLonger()
    }
  }

  /**
   * Sends claimed messages, a few at a time, until they're all sent or sending pauses
   */
  private async sendBatch(
    claimed: OutgoingMessage[],
    claimedAt: number
  ): Promise<void> {
    const sendBefore = this.sendBefore(claimedAt)
    const throttle = throat(SEND_CONCURRENCY)
    const notTried: OutgoingMessageClaim[] = []
    // Every send handles its own failure, so this waits for all of them, even when sending pauses part way
    await Promise.all(
      claimed.map(async outgoingMessage =>
        throttle(async () => {
          if (this.isPaused || this.isStopping || Date.now() > sendBefore) {
            notTried.push(toClaim(outgoingMessage))
            return
          }
          const result = await this.send(outgoingMessage)
          if (result.sent) {
            this.lastFailedMessageId = undefined
          } else {
            this.failed(result.error, outgoingMessage)
          }
        })
      )
    )
    await this.release(notTried)
  }

  /**
   * Handles a message that failed to send. A failure only holds that message back, and the next message sent shows
   * whether it was only that message. A different message failing for the first time before another is sent pauses
   * sending, while a message that has failed before, such as one the broker always rejects, never does.
   */
  private failed(error: unknown, outgoingMessage: OutgoingMessage): void {
    if (isNotSendable(error)) {
      this.logNotSendable(error, outgoingMessage)
      return
    }
    if (!this.isPaused && hasFailedBefore(outgoingMessage)) {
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
    if (this.isPaused || isAnotherFailure) {
      this.pause(error, outgoingMessage)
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

  /**
   * Handles a reply that failed to send, which is retried when its lease ends. Anyone who sends requests can make
   * their replies fail, so failures are logged at most once per `errorLogIntervalMs`, with how many there were. One
   * whose address the transport doesn't send to is kept too, since another bus that shares the store, or this one
   * once its transport is configured differently, may send to that address.
   */
  private replyFailed(error: unknown, outgoingMessage: OutgoingMessage): void {
    if (isInstanceOf(error, ReturnAddressInvalid)) {
      this.logFailure(this.invalidAddresses, error, outgoingMessage, context =>
        this.logger.error(
          "Failed to send stored replies, because this bus' transport doesn't send to their addresses. They're kept, and each is retried when its lease ends. Fix the configuration of this bus' transport, or delete the replies from the store. This is the latest one.",
          context
        )
      )
      return
    }
    this.logFailure(this.replyFailures, error, outgoingMessage, context =>
      this.logger.warn(
        "Failed to send stored replies. They're kept, and each is retried when its lease ends. This is the latest one.",
        context
      )
    )
  }

  /**
   * Logs a send or publish the transport can't send. It's kept and retried when its lease ends, since another bus that
   * shares the store, or this one once it's configured differently, may have a higher limit.
   */
  private logNotSendable(
    error: unknown,
    outgoingMessage: OutgoingMessage
  ): void {
    this.logFailure(this.notSendable, error, outgoingMessage, context =>
      this.logger.error(
        "Failed to send stored messages, because this bus' transport can't send them. They're kept, and each is retried when its lease ends. Raise the limit in the configuration of this bus' transport if the broker allows it, or delete the messages from the store. This is the latest one.",
        context
      )
    )
  }

  /**
   * Logs a kind of failure at most once per `errorLogIntervalMs`, with how many there were since it was last logged
   */
  private logFailure(
    log: FailureLog,
    error: unknown,
    outgoingMessage: OutgoingMessage,
    write: (context: object) => void
  ): void {
    log.failuresSinceLastLog++
    const now = Date.now()
    if (now - log.lastLoggedAt < this.options.errorLogIntervalMs) {
      return
    }
    write({
      failuresSinceLastLog: log.failuresSinceLastLog,
      messageId: outgoingMessage.id,
      messageName: (outgoingMessage.message as Message).$name,
      attempts: outgoingMessage.attempts,
      error: serializeError(error)
    })
    log.lastLoggedAt = now
    log.failuresSinceLastLog = 0
  }

  /**
   * Makes claimed messages that weren't tried claimable again straight away. It never throws.
   */
  private async release(claims: OutgoingMessageClaim[]): Promise<void> {
    if (claims.length === 0) {
      return
    }
    try {
      await this.store.releaseOutgoingMessages(claims)
    } catch (error) {
      this.logger.debug(
        `Failed to release ${this.sendsKind} that were not tried. They will be claimable when their lease ends.`,
        { numMessages: claims.length, error: serializeError(error) }
      )
    }
  }

  /**
   * Sends one message and deletes it once it's sent. It never throws.
   */
  private async send(outgoingMessage: OutgoingMessage): Promise<SendResult> {
    const result = await this.sendWithTimeout(outgoingMessage)
    if (result.sent) {
      await this.deleteSent(outgoingMessage)
    }
    return result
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

  private async sendWithTimeout(
    outgoingMessage: OutgoingMessage
  ): Promise<SendResult> {
    const { sendTimeoutMs } = this.options
    let timeout: NodeJS.Timeout | undefined
    let didTimeOut = false
    const timedOut = new Promise<SendResult>(resolve => {
      timeout = setTimeout(() => {
        didTimeOut = true
        resolve({
          sent: false,
          // Only logged, so it doesn't need an error class
          error: {
            message: `Sending the message took longer than ${sendTimeoutMs}ms`
          }
        })
      }, sendTimeoutMs)
    })
    const sent = this.sendMessage(outgoingMessage, sendTimeoutMs).then(
      (): SendResult => ({ sent: true }),
      (error: unknown): SendResult => ({ sent: false, error })
    )
    try {
      const result = await Promise.race([sent, timedOut])
      if (didTimeOut) {
        this.trackAbandonedSend(outgoingMessage, sent)
      }
      return result
    } finally {
      clearTimeout(timeout)
    }
  }

  /**
   * Keeps a send that timed out until it finishes, so `stop()` can wait for it. If the message is sent after all, it's
   * deleted, or one that always takes too long would be sent again each time its lease ends. That's right even if
   * another process has claimed it by then, and if the store was disposed first, the failed delete is only logged.
   */
  private trackAbandonedSend(
    outgoingMessage: OutgoingMessage,
    sending: Promise<SendResult>
  ): void {
    const tracked = sending.then(async ({ sent }) => {
      if (sent) {
        await this.deleteSent(outgoingMessage)
      }
      this.abandonedSends.delete(tracked)
    })
    this.abandonedSends.add(tracked)
  }

  /**
   * Waits up to `sendTimeoutMs` for sends that timed out to finish, and those sent to be deleted, so the transport and
   * store aren't closed under them
   */
  private async waitForAbandonedSends(): Promise<void> {
    if (this.abandonedSends.size === 0) {
      return
    }
    let timeout: NodeJS.Timeout | undefined
    await Promise.race([
      Promise.all(this.abandonedSends),
      new Promise<void>(resolve => {
        timeout = setTimeout(resolve, this.options.sendTimeoutMs)
      })
    ])
    clearTimeout(timeout)
  }

  /**
   * Claims due messages, pausing sending if the store can't be read
   * @returns the claimed messages, or `undefined` if the store failed
   */
  private async claim(limit: number): Promise<OutgoingMessage[] | undefined> {
    try {
      return await this.store.claimDueOutgoingMessages({
        replies: this.replies,
        limit,
        leaseMs: this.options.leaseMs,
        maxLeaseMs: this.options.maxLeaseMs
      })
    } catch (error) {
      if (this.isPaused) {
        this.logWhilePaused(`Failed to claim ${this.sendsKind} again`, {
          error: serializeError(error)
        })
      } else {
        this.pause(error)
      }
      return undefined
    }
  }

  /**
   * Pauses sending after a failure. Only the first failure is logged; failures while it's paused are throttled.
   */
  private pause(error: unknown, outgoingMessage?: OutgoingMessage): void {
    if (this.isPaused) {
      this.logWhilePaused('Sending a scheduled message failed while paused', {
        messageId: outgoingMessage?.id,
        error: serializeError(error)
      })
      return
    }
    this.isPaused = true
    this.pausedAt = Date.now()
    this.pauseMs = this.options.pauseMs
    // Probe failures are throttled from here, so the warning below isn't followed straight away by another log
    this.lastErrorLoggedAt = Date.now()
    this.errorsSinceLastLog = 0
    this.logger.warn(
      outgoingMessage
        ? 'Paused sending scheduled messages, because one failed to send. Nothing is dropped: sending resumes once a probe succeeds, and this message is retried when its lease ends.'
        : `Paused sending ${this.sendsKind}, because they could not be claimed from the store. Nothing is dropped: sending resumes once the store can be read.`,
      {
        messageId: outgoingMessage?.id,
        attempts: outgoingMessage?.attempts,
        probeInMs: this.pauseMs,
        error: serializeError(error)
      }
    )
  }

  private pauseLonger(): void {
    this.pauseMs = Math.min(this.pauseMs * 2, this.options.maxPauseMs)
  }

  private resume(): void {
    this.isPaused = false
    this.lastFailedMessageId = undefined
    this.logger.info(`Resumed sending ${this.sendsKind}`, {
      pausedForMs: Date.now() - this.pausedAt,
      failuresSinceLastLog: this.errorsSinceLastLog
    })
    this.pauseMs = this.options.pauseMs
    this.errorsSinceLastLog = 0
  }

  /**
   * Logs a failure while sending is paused, at most once per `errorLogIntervalMs`
   */
  private logWhilePaused(message: string, context: object): void {
    this.errorsSinceLastLog++
    const now = Date.now()
    if (now - this.lastErrorLoggedAt < this.options.errorLogIntervalMs) {
      return
    }
    this.logger.warn(`${message}, so sending ${this.sendsKind} stays paused`, {
      ...context,
      failuresSinceLastLog: this.errorsSinceLastLog,
      probeInMs: this.pauseMs
    })
    this.lastErrorLoggedAt = now
    this.errorsSinceLastLog = 0
  }

  private async run(): Promise<void> {
    while (this.isRunning) {
      await this.dispatchDueMessages()
      if (!this.isRunning) {
        return
      }
      await this.waitForNextCheck()
    }
  }

  /**
   * Schedules the next run of the periodic task, if there is one
   * @param delayMs how long to wait, before the jitter is added
   */
  private schedulePeriodicTask(delayMs: number): void {
    const task = this.periodicTask
    if (!task) {
      return
    }
    this.periodicTaskTimer = setTimeout(
      () => {
        this.periodicTaskTimer = undefined
        this.periodicTaskRun = this.runPeriodicTask(task)
      },
      delayMs + Math.random() * task.jitterMs
    )
  }

  /**
   * Runs the periodic task, then schedules the next run unless the dispatcher has stopped. It never throws.
   */
  private async runPeriodicTask(task: PeriodicTask): Promise<void> {
    const signal = this.periodicTaskAbort.signal
    try {
      await task.run(signal)
    } catch (error) {
      if (!signal.aborted) {
        this.logger.warn(
          `Failed to run ${task.name}. It runs again in ${task.intervalMs}ms.`,
          { task: task.name, error: serializeError(error) }
        )
      }
    } finally {
      this.periodicTaskRun = undefined
      if (this.isRunning) {
        this.schedulePeriodicTask(task.intervalMs)
      }
    }
  }

  /**
   * Waits until the next poll, or until the earliest message this process stored since the last wait is due. While
   * sending is paused, waits until the next probe instead.
   */
  private async waitForNextCheck(): Promise<void> {
    const nextCheckAt = this.isPaused
      ? Date.now() + this.pauseMs
      : Math.min(
          Date.now() + this.options.pollIntervalMs,
          this.earliestScheduledAt
        )
    this.earliestScheduledAt = Infinity
    await new Promise<void>(resolve => {
      this.wake = () => {
        clearTimeout(this.wakeTimer)
        this.wakeTimer = undefined
        this.wake = undefined
        this.wakeAt = Infinity
        resolve()
      }
      this.setWakeTimer(nextCheckAt)
    })
  }

  private setWakeTimer(wakeAt: number): void {
    clearTimeout(this.wakeTimer)
    this.wakeAt = wakeAt
    // A timer can fire a millisecond before the clock reaches its time, which would leave the message for the next poll
    this.wakeTimer = setTimeout(
      () => this.wake?.(),
      Math.max(0, wakeAt - Date.now() + 1)
    )
  }
}
