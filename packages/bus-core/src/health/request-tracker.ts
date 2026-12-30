import { Milliseconds } from '../util'
import { readOr } from '../util/error-text'
import { ConnectionHealth } from './connection-health'

/**
 * How long something has to be down before the bus is unhealthy, so that a dropped connection isn't
 */
export const UNHEALTHY_AFTER_MS: Milliseconds = 5_000

/**
 * What the code of an error can be made of, which leaves out text
 */
const CODE = /^[A-Za-z0-9_.-]{1,64}$/

/**
 * Checks that something is a code that can be shown
 */
export const toCode = (value: unknown): string | undefined => {
  const code = typeof value === 'number' ? String(value) : value
  return typeof code === 'string' && CODE.test(code) ? code : undefined
}

/**
 * Gets the code of anything that was thrown, or else its name. Never its message, which can quote hosts and users.
 */
const errorCodeOf = (error: unknown): string | undefined => {
  const { code, name } = {
    code: readOr(() => (error as { code?: unknown }).code, undefined),
    name: readOr(() => (error as { name?: unknown }).name, undefined)
  }
  return toCode(code) ?? (name === 'Error' ? undefined : toCode(name))
}

export interface RequestTrackerOptions {
  /**
   * What's wrong when the requests fail
   */
  reason: string
  /**
   * How long a request may take. Leave it out if it can wait for something else than an answer, such as a message.
   */
  answerWithinMs?: Milliseconds
  /**
   * How long after the last failure to take the request that's pending for one that works, and waits
   */
  forgetAfterMs?: Milliseconds
  /**
   * When whatever makes the requests last got an answer, if it can while one is pending
   */
  lastAnswer?: () => Date | undefined
}

/**
 * Tells from requests that are made over and over whether what they're sent to answers. One that fails is never enough: a
 * second has to fail at least 5 seconds after the first, with no answer in between. One that's had no answer for too long
 * counts at once. Then only an answer ends it, not the request being given up on.
 */
export class RequestTracker {
  private readonly pending = new Set<{ startedAt: number }>()
  private answeredAtMs = -Infinity
  private failingSince: number | undefined
  private lastFailedAt = -Infinity
  private code: string | undefined

  constructor(private readonly options: RequestTrackerOptions) {}

  /**
   * Forgets what it has seen, as when the bus starts again
   */
  reset(): void {
    this.answeredAtMs = -Infinity
    this.failingSince = undefined
  }

  /**
   * Makes a request, and settles as it does
   */
  async track<T>(request: () => Promise<T>): Promise<T> {
    const pending = { startedAt: Date.now() }
    this.pending.add(pending)
    try {
      const answer = await request()
      this.answeredAtMs = Date.now()
      this.failingSince = undefined
      return answer
    } catch (error) {
      this.failed(error, pending.startedAt)
      throw error
    } finally {
      this.pending.delete(pending)
    }
  }

  /**
   * When a request last got an answer
   */
  get answeredAt(): Date | undefined {
    return Number.isFinite(this.answeredAtMs)
      ? new Date(this.answeredAtMs)
      : undefined
  }

  /**
   * Whether the last request failed, even if that's not for long enough to be `down`
   */
  get isFailing(): boolean {
    return this.failingSince !== undefined && !this.hasRecovered()
  }

  /**
   * How long the oldest request has been waiting
   */
  get waitingMs(): Milliseconds {
    return this.pending.size ? Date.now() - this.oldestStartedAt : 0
  }

  get health(): ConnectionHealth {
    const { failingSince, code, answeredAt } = this
    const { reason } = this.options
    if (
      this.isFailing &&
      this.lastFailedAt - failingSince! >= UNHEALTHY_AFTER_MS
    ) {
      return {
        status: 'down',
        since: new Date(failingSince!),
        answeredAt,
        reason,
        code
      }
    }
    if (this.pending.size && this.isOverdue(this.oldestStartedAt)) {
      const since = Math.min(failingSince ?? Infinity, this.oldestStartedAt)
      return {
        status: 'down',
        since: new Date(since),
        answeredAt,
        reason: `${reason}: no answer`
      }
    }
    return answeredAt ? { status: 'up', answeredAt } : { status: 'unknown' }
  }

  private get oldestStartedAt(): number {
    return Math.min(...[...this.pending].map(({ startedAt }) => startedAt))
  }

  private failed(error: unknown, startedAt: number): void {
    if (this.hasRecovered()) {
      this.failingSince = undefined
    }
    this.failingSince ??= this.isOverdue(startedAt) ? startedAt : Date.now()
    this.lastFailedAt = Date.now()
    this.code = errorCodeOf(error)
  }

  /**
   * Whether a request has had no answer for too long, and neither has any other
   */
  private isOverdue(startedAt: number): boolean {
    const { answerWithinMs = Infinity } = this.options
    return Date.now() - Math.max(startedAt, this.answeredAtMs) >= answerWithinMs
  }

  private hasRecovered(): boolean {
    const { lastAnswer, forgetAfterMs = Infinity } = this.options
    return (
      Date.now() - this.lastFailedAt >= forgetAfterMs ||
      +(lastAnswer?.() ?? -Infinity) > this.lastFailedAt
    )
  }
}
