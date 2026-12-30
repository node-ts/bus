import { TransactionRolledBack } from '../outbox'
import { Milliseconds } from '../util'
import { isInstanceOf } from '../util/error-text'
import { settleWithin } from '../util/settle-within'
import { ShutdownTimeoutPassed, TransactionOutcomeUnknown } from './error'

/**
 * How long before the end handlers are told to stop: a fifth of the time, and at most this
 */
const MAX_ENDING_MS: Milliseconds = 5_000

/**
 * What all sends and `transaction()` calls share once the time is used up
 */
const LATE_MS: Milliseconds = 1_000

/**
 * The time that `withShutdownTimeout()` gives a bus to stop, from one `start()` to the next. It's used up while `stop()` or
 * `dispose()` is waited for, and not in between. Without the setting it never ends.
 *
 * What the application sends in between shares it. Only what fails uses it up, and that comes back as time goes by, so that
 * a bus that's paused can go on sending after its broker was down for long.
 */
export class ShutdownBudget {
  private usedMs: Milliseconds = 0
  /**
   * How many calls of `stop()` and `dispose()` haven't finished, and when the first of them began
   */
  private numOpen = 0
  private openSince = 0
  /**
   * What failed sends had used when the last of them failed
   */
  private failedMs: Milliseconds = 0
  private failedAt = 0
  private readonly endingMs: Milliseconds
  private silence: number | undefined
  private hasBegun = false
  private hasToldHandlers = false
  private isGivenUp = false

  /**
   * @param timeoutMs the setting, or undefined without it
   * @param tellHandlers called once when the time is nearly up
   */
  constructor(
    readonly timeoutMs: Milliseconds | undefined,
    private readonly tellHandlers: () => void
  ) {
    this.endingMs = Math.min((timeoutMs ?? 0) / 5, MAX_ENDING_MS)
  }

  /**
   * Whether there's a limit at all
   */
  get isLimited(): boolean {
    return this.timeoutMs !== undefined
  }

  /**
   * What's left of the time, which is `Infinity` without the setting
   */
  get leftMs(): Milliseconds {
    const now = performance.now()
    return (
      (this.timeoutMs ?? Infinity) -
      this.usedMs -
      (this.numOpen ? now - this.openSince : this.failedMsAt(now))
    )
  }

  /**
   * Since when the broker and database haven't answered, in this `stop()` or `dispose()` or one it follows on from
   */
  get silentSince(): number | undefined {
    return this.silence
  }

  /**
   * Notes that for the next `stop()` or `dispose()`, which without the setting has a time of its own
   */
  noteSilence(since: number | undefined): void {
    this.silence = this.isLimited ? since : undefined
  }

  /**
   * Whether the handlers have been told to stop, which goes for those of messages that are only read now too
   */
  get isEnding(): boolean {
    return this.hasToldHandlers
  }

  /**
   * Notes that the bus was told to stop, from when its sends have a limit too
   */
  begin(): void {
    this.hasBegun = true
  }

  /**
   * Begins to use up the time, for as long as a `stop()` or `dispose()` is waited for
   * @returns what ends that
   */
  use(): () => void {
    this.begin()
    if (this.numOpen++ === 0) {
      this.openSince = performance.now()
      // Counts for good from here
      this.usedMs += this.failedMsAt(this.openSince)
      this.failedMs = 0
    }
    return () => {
      if (--this.numOpen === 0) {
        this.usedMs += performance.now() - this.openSince
      }
    }
  }

  /**
   * Tells the handlers to stop, if the time is nearly up
   * @returns how long until that changes, or the time is up
   */
  check(): Milliseconds {
    const { leftMs, endingMs } = this
    if (leftMs > endingMs) {
      return leftMs - endingMs
    }
    if (!this.hasToldHandlers) {
      this.hasToldHandlers = true
      this.tellHandlers()
    }
    return leftMs
  }

  /**
   * Notes that `dispose()` has stopped waiting for what's in progress, which then mustn't save or send anything. Without
   * the setting, work that finishes late still tries to, as it did before there was one.
   */
  giveUp(): void {
    this.isGivenUp = this.isLimited
  }

  /**
   * Called where the bus begins to keep what some work did
   * @throws ShutdownTimeoutPassed if `dispose()` has stopped waiting for that work
   */
  assertNotGivenUp(): void {
    if (this.isGivenUp) {
      throw new ShutdownTimeoutPassed(this.timeoutMs!)
    }
  }

  /**
   * Waits for what the application does outside a handler, such as a send, for no longer than what's left of the time once
   * the bus was told to stop
   * @param start starts it
   * @param toError creates what to throw if it takes longer. It isn't cancelled.
   */
  async limit<T>(start: () => Promise<T>, toError: () => Error): Promise<T> {
    if (!this.isLimited || !this.hasBegun) {
      return start()
    }
    const since = performance.now()
    const { leftMs } = this
    try {
      const settled = await settleWithin(
        start,
        Math.max(leftMs > 0 ? leftMs : leftMs + LATE_MS, 0)
      )
      if (!settled.inTime) {
        throw toError()
      }
      return settled.value
    } catch (error) {
      if (!this.numOpen) {
        // Those that overlap count once
        const now = performance.now()
        this.failedMs =
          this.failedMsAt(since) + now - Math.max(since, this.failedAt)
        this.failedAt = now
      }
      throw error
    }
  }

  /**
   * Runs a `transaction()`, whose caller mustn't take it for undone if it may have been kept
   * @param run runs it. It calls the first function it's given before the work begins, which throws if the caller was told
   * that it's too late, and the second once the work has ended, which throws if it's too late to keep that.
   * @param isNested whether it's part of a handler or another transaction, which has no limit of its own
   * @throws ShutdownTimeoutPassed if nothing of it is kept, because the time is up
   * @throws TransactionOutcomeUnknown if the time was up while it was being committed
   */
  async limitTransaction<T>(
    run: (assertNotLate: () => void, beginFlush: () => void) => Promise<T>,
    isNested: boolean
  ): Promise<T> {
    let isLate = false
    let hasFlushBegun = false
    const toError = (cause?: unknown) => {
      isLate = true
      return hasFlushBegun
        ? new TransactionOutcomeUnknown(this.timeoutMs!, cause)
        : new ShutdownTimeoutPassed(this.timeoutMs!)
    }
    const assertNotLate = () => {
      if (isLate) {
        throw new ShutdownTimeoutPassed(this.timeoutMs!)
      }
    }
    const start = async () => {
      try {
        return await run(assertNotLate, () => {
          assertNotLate()
          this.assertNotGivenUp()
          hasFlushBegun = true
        })
      } catch (error) {
        // Its connection may have been closed once the database had committed it
        throw hasFlushBegun &&
          this.isGivenUp &&
          !isInstanceOf(error, TransactionRolledBack)
          ? toError(error)
          : error
      }
    }
    return isNested ? start() : this.limit(start, toError)
  }

  private failedMsAt(time: number): Milliseconds {
    return Math.max(this.failedMs - Math.max(time - this.failedAt, 0), 0)
  }
}
