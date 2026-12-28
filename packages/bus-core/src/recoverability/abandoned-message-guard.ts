import { TransportMessage } from '../transport'
import { Milliseconds, sleep } from '../util'

/**
 * What to do with a message that was received: handle it, put it back in the queue for a while, or move it to the dead
 * letter queue unhandled
 */
export type Admission = 'handle' | 'setAside' | 'deadLetter'

/**
 * How a message's last attempt is kept apart from the last attempts of others
 */
export interface IsolationTimings {
  /**
   * How long a last attempt waits before it's handled, so that those that arrived with it are set aside first
   */
  waitMs: Milliseconds
  /**
   * The least time another message is set aside for. It must be longer than `waitMs`, or that message is back by the time
   * the last attempt stops the process.
   */
  minSetAsideMs: Milliseconds
  /**
   * The most time another message is set aside for
   */
  maxSetAsideMs: Milliseconds
  /**
   * How long others are set aside for one last attempt, in case it never ends
   */
  maxIsolationMs: Milliseconds
}

export const DEFAULT_ISOLATION_TIMINGS: Readonly<IsolationTimings> =
  Object.freeze({
    waitMs: 1_000,
    minSetAsideMs: 5_000,
    maxSetAsideMs: 10_000,
    maxIsolationMs: 60_000
  })

/**
 * Stops messages that were delivered again and again without being settled, because handling them stops the process or
 * outlasts their lease. The recoverability policy is never asked about those, as nothing is thrown.
 *
 * A process that stops abandons every message it was handling, and they'd all reach the limit together. So it handles one
 * message at a time that's on its last attempt, and has the others set aside meanwhile: if the process stops again, only
 * that one has reached the limit.
 */
export class AbandonedMessageGuard {
  /**
   * The message whose last attempt others wait for
   */
  private isolated: TransportMessage<unknown> | undefined
  private isolationTimeout: NodeJS.Timeout | undefined

  /**
   * @param limit how many deliveries in a row can be abandoned before the message is dead-lettered
   * @param concurrency how many messages the bus handles at once
   * @param isolates whether messages can be set aside
   * @param timings how long to wait, set aside and isolate for
   */
  constructor(
    readonly limit: number,
    private readonly concurrency: number,
    private readonly isolates: boolean,
    private readonly timings: Readonly<IsolationTimings>
  ) {}

  /**
   * Decides what to do with a message, before any middleware or handler runs. If it's handled, call `release` once it's
   * settled.
   */
  async admit(message: TransportMessage<unknown>): Promise<Admission> {
    const abandonedDeliveries = message.abandonedDeliveries ?? 0
    if (abandonedDeliveries >= this.limit) {
      return 'deadLetter'
    }
    const isLastRetry =
      abandonedDeliveries > 0 && abandonedDeliveries === this.limit - 1
    if (!isLastRetry || !this.isolates) {
      return 'handle'
    }
    if (this.isolated) {
      return 'setAside'
    }
    this.isolated = message
    this.isolationTimeout = setTimeout(
      () => this.release(message),
      this.timings.maxIsolationMs
    )
    this.isolationTimeout.unref()
    if (this.concurrency > 1) {
      await sleep(this.timings.waitMs)
    }
    return 'handle'
  }

  /**
   * Lets the next message have its last attempt, if this one was having it
   */
  release(message: TransportMessage<unknown>): void {
    if (this.isolated === message) {
      this.isolated = undefined
      clearTimeout(this.isolationTimeout)
    }
  }

  /**
   * How long to set a message aside for. It varies, so that messages that were set aside together don't come back
   * together.
   */
  setAsideDelay(): Milliseconds {
    const { minSetAsideMs, maxSetAsideMs } = this.timings
    return Math.round(
      minSetAsideMs + Math.random() * (maxSetAsideMs - minSetAsideMs)
    )
  }
}
