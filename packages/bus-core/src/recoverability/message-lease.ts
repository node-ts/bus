import { Logger } from '../logger'
import { Transport, TransportMessage } from '../transport'
import { describeMessage } from '../transport/describe-message'
import { Milliseconds, serializeError } from '../util'
import { MAX_TIMER_MS } from '../util/max-timer-ms'
import { MessageLeaseEnded, MessageLeaseEndReason } from './error'

/**
 * How long the bus renews a message's lease for, unless `withMaxLeaseRenewal()` is called
 */
export const DEFAULT_MAX_LEASE_RENEWAL_MS: Milliseconds = 300_000

/**
 * One delivery of a message, for as long as it's being handled. It renews the time that the transport holds the message
 * for, every third of it, so that two attempts in a row can fail. Once the message is, or is about to be, delivered again,
 * it tells the handlers to stop.
 *
 * It decides nothing about the message: work that's finished once the lease has ended is kept as usual, and it's the
 * transport that settles nothing with a receipt that's no longer valid.
 */
export class MessageLease<TTransportMessage = unknown> {
  /**
   * When the message was read, on the clock of `performance.now()`
   */
  readonly startedAt = performance.now()
  private readonly controller = new AbortController()
  private readonly renewUntil: number
  /**
   * When the lease ends for certain, on the clock of `performance.now()`. The transport may hold the message a bit longer.
   */
  private endsAt: number
  private timer: NodeJS.Timeout | undefined
  /**
   * Whether the last attempt hasn't been answered
   */
  private isWaiting = false
  /**
   * Whether attempts have failed since the last that succeeded
   */
  private isFailing = false
  /**
   * Whether it ended, and wasn't renewed after all
   */
  private hasEnded = false
  private isStopped = false

  /**
   * Begins when the message has been read
   * @param transport what holds the message, or undefined if that's not up to the bus, as with a `Receiver`
   * @param maxRenewalMs how long after now it's still renewed
   */
  constructor(
    private readonly message: TransportMessage<TTransportMessage>,
    private readonly transport:
      Pick<Transport<TTransportMessage>, 'leaseMs' | 'renewLease'> | undefined,
    maxRenewalMs: Milliseconds,
    private readonly logger: Logger
  ) {
    const now = this.startedAt
    this.renewUntil = now + maxRenewalMs
    this.endsAt = now + this.leaseMs
    if (this.leaseMs) {
      this.schedule(now + this.leaseMs / 3, () => this.renew())
    }
  }

  /**
   * What `ctx.signal` is
   */
  get signal(): AbortSignal {
    return this.controller.signal
  }

  /**
   * Tells the handlers to stop. Only the first reason counts.
   */
  abort(reason: Error): void {
    this.controller.abort(reason)
  }

  /**
   * Stops renewing it, before the message is settled. An attempt that hasn't been answered isn't waited for: the transport
   * makes sure that it can't undo what settles the message.
   */
  stop(): void {
    this.isStopped = true
    clearTimeout(this.timer)
  }

  private get leaseMs(): Milliseconds {
    return this.transport?.leaseMs ?? 0
  }

  private renew(): void {
    const now = performance.now()
    if (now >= this.renewUntil || !this.transport?.renewLease) {
      this.letEnd()
      return
    }
    if (this.isWaiting) {
      this.noteFailure({ message: 'The transport has not answered yet' })
    }
    if (this.isFailing && now >= this.endsAt) {
      this.end(MessageLeaseEndReason.NotRenewed)
    }
    this.schedule(now + this.leaseMs / 3, () => this.renew())
    this.isWaiting = true
    // Not waited for, so that one that gets no answer doesn't hold up the next. It never rejects.
    void this.ask()
  }

  /**
   * Asks the transport to hold the message for another lease from now
   */
  private async ask(): Promise<void> {
    const askedAt = performance.now()
    let isHeld: boolean
    try {
      isHeld = await this.transport!.renewLease!(this.message)
    } catch (error) {
      this.isWaiting = false
      this.noteFailure(error)
      return
    }
    this.isWaiting = false
    if (this.isStopped) {
      return
    }
    if (isHeld) {
      // Even after it was taken for ended, if no other receiver has taken the message since
      this.isFailing = false
      this.hasEnded = false
      this.endsAt = Math.max(this.endsAt, askedAt + this.leaseMs)
      return
    }
    this.stop()
    this.end(MessageLeaseEndReason.TakenOver)
  }

  private noteFailure(error: unknown): void {
    if (!this.isFailing && !this.isStopped) {
      this.logger.warn(
        "Could not renew a message's lease while it's being handled. The bus tries again until it's settled.",
        { ...describeMessage(this.message), error: serializeError(error) }
      )
    }
    this.isFailing = true
  }

  /**
   * Lets the lease run out, once it's been renewed for as long as it may be. The handlers have the last third of it to stop.
   */
  private letEnd(): void {
    this.schedule(this.endsAt - this.leaseMs / 3, () => {
      this.abort(this.toError(MessageLeaseEndReason.MaximumReached))
      this.schedule(this.endsAt, () =>
        this.end(MessageLeaseEndReason.MaximumReached)
      )
    })
  }

  private end(why: MessageLeaseEndReason): void {
    if (this.hasEnded) {
      return
    }
    this.hasEnded = true
    const error = this.toError(why)
    this.logger.warn(
      "The lease of a message ended while it's being handled, so it may be handled again",
      { ...describeMessage(this.message), why, help: error.help }
    )
    this.abort(error)
  }

  private toError(why: MessageLeaseEndReason): MessageLeaseEnded {
    const { messageName, messageId } = describeMessage(this.message)
    return new MessageLeaseEnded(why, messageName, messageId)
  }

  private schedule(at: number, run: () => void): void {
    // Rounded up, since Node.js cuts a fraction off, and it would then run just before the lease ends
    const delay = Math.max(0, Math.ceil(at - performance.now()))
    this.timer = setTimeout(run, Math.min(delay, MAX_TIMER_MS))
    // The process can end while a handler that never does holds nothing else open
    this.timer.unref()
  }
}
