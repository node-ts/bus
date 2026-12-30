import { Milliseconds } from '../util'
import { settleWithin } from '../util/settle-within'
import { SendTimedOutAtShutdown, ShutdownTimeoutPassed } from './error'

/**
 * How long before the end handlers are told to stop: a fifth of the time, and at most this
 */
const MAX_ENDING_MS: Milliseconds = 5_000

/**
 * What all sends share once the time is used up
 */
const LATE_SENDS_MS: Milliseconds = 1_000

/**
 * A stretch of time, on the clock of `performance.now()`
 */
interface Stretch {
  from: number
  until: number
}

/**
 * Adds a stretch that ends now, merged with those it overlaps, so that no time counts twice
 */
const addStretch = (stretches: Stretch[], from: number): Stretch[] => {
  const overlapping = stretches.filter(({ until }) => until >= from)
  return [
    ...stretches.filter(({ until }) => until < from),
    {
      from: Math.min(from, ...overlapping.map(stretch => stretch.from)),
      until: performance.now()
    }
  ]
}

/**
 * The time that `withShutdownTimeout()` gives a bus to stop, from one `start()` to the next. It's used up while `stop()`,
 * `dispose()`, or a send that then fails is waited for, and not in between. Without the setting it never ends.
 */
export class ShutdownBudget {
  private used: Stretch[] = []
  /**
   * When each `stop()` and `dispose()` that hasn't finished began, the first one first
   */
  private readonly open = new Set<{ since: number }>()
  private readonly endingMs: Milliseconds
  /**
   * Since when the broker and database haven't answered, in this `stop()` or `dispose()` or one it follows on from
   */
  silentSince: number | undefined
  private hasBegun = false
  private hasToldHandlers = false
  private hasGivenUp = false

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
    const [first] = this.open
    const used = first ? addStretch(this.used, first.since) : this.used
    return (
      (this.timeoutMs ?? Infinity) -
      used.reduce((ms, { from, until }) => ms + until - from, 0)
    )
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
    const use = { since: performance.now() }
    this.open.add(use)
    return () => {
      this.used = addStretch(this.used, use.since)
      this.open.delete(use)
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
    this.hasGivenUp = this.isLimited
  }

  /**
   * Called where the bus begins to keep what some work did
   * @throws ShutdownTimeoutPassed if `dispose()` has stopped waiting for that work
   */
  assertNotGivenUp(): void {
    if (this.hasGivenUp) {
      throw new ShutdownTimeoutPassed(this.timeoutMs!)
    }
  }

  /**
   * Waits for a send made outside a handler, for no longer than what's left of the time once the bus was told to stop. Only
   * one that fails uses it up, so a bus that's stopped for long can go on sending.
   * @throws SendTimedOutAtShutdown if it takes longer
   */
  async limitSend(
    send: () => Promise<void>,
    messageName: string
  ): Promise<void> {
    if (!this.isLimited || !this.hasBegun) {
      return send()
    }
    const since = performance.now()
    const { leftMs } = this
    try {
      const { inTime } = await settleWithin(
        send,
        Math.max(leftMs > 0 ? leftMs : leftMs + LATE_SENDS_MS, 0)
      )
      if (!inTime) {
        throw new SendTimedOutAtShutdown(messageName, this.timeoutMs!)
      }
    } catch (error) {
      this.used = addStretch(this.used, since)
      throw error
    }
  }
}
