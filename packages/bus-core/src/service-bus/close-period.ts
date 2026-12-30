import { Milliseconds } from '../util'
import { ShutdownBudget } from './shutdown-budget'
import { WorkInProgress } from './work-in-progress'

/**
 * How long a bus that's being stopped or disposed waits for its broker and database. It's over 20 s, the longest an SQS
 * long poll can take: ending one early could hide a message until its visibility timeout, and count a failed attempt. It's
 * under 30 s, which is how long Kubernetes gives a process to end by default.
 */
const CLOSE_TIMEOUT_MS: Milliseconds = 25_000

/**
 * How long a `stop()` or `dispose()` waits. Its broker and database have `CLOSE_TIMEOUT_MS` to answer, from when none of the
 * user's code that had begun by then is running. With `withShutdownTimeout()`, everything has to be done within its budget.
 */
export class ClosePeriod {
  private readonly controller = new AbortController()
  private readonly passed = Promise.withResolvers<false>()
  private readonly ended = Promise.withResolvers<void>()
  private readonly stopFollowing: () => void
  private readonly stopUsingBudget: () => void
  private timeout: NodeJS.Timeout | undefined
  /**
   * Since when the broker and database are all that's waited for, or `undefined` while the user's code is running
   */
  private quietSince: number | undefined

  constructor(
    workInProgress: WorkInProgress,
    private readonly budget: ShutdownBudget
  ) {
    this.stopUsingBudget = budget.use()
    this.stopFollowing = workInProgress.follow((count, isUserCodeRunning) => {
      if (!count) {
        this.ended.resolve()
      }
      if (isUserCodeRunning) {
        this.quietSince = undefined
      } else {
        this.quietSince ??= budget.silentSince ?? performance.now()
      }
      if (budget.isLimited) {
        // The next stop() or dispose() waits for the rest of it only
        budget.silentSince = this.quietSince
      }
      this.wait()
    })
  }

  /**
   * Aborted once it has passed
   */
  get signal(): AbortSignal {
    return this.controller.signal
  }

  /**
   * Whether it's still waiting for the user's code
   */
  get isUserCodeRunning(): boolean {
    return this.quietSince === undefined
  }

  /**
   * Settles once the messages and `transaction()` calls that had begun when it was created are finished
   */
  get workEnded(): Promise<void> {
    return this.ended.promise
  }

  /**
   * Waits for work until it has passed
   * @returns whether the work was done in time
   */
  async allows(work: Promise<unknown>): Promise<boolean> {
    return Promise.race([work.then(() => true), this.passed.promise])
  }

  /**
   * Ends it, once there's nothing left to wait for
   */
  end(): void {
    clearTimeout(this.timeout)
    this.stopFollowing()
    this.stopUsingBudget()
    if (!this.signal.aborted) {
      // They did answer
      this.budget.silentSince = undefined
    }
  }

  /**
   * Waits until the next thing that time decides. Even if that's now, work that's already done is let through first.
   */
  private wait(): void {
    clearTimeout(this.timeout)
    if (this.signal.aborted) {
      return
    }
    const waitMs = Math.min(this.leftMs, this.budget.check())
    if (waitMs !== Infinity) {
      this.timeout = setTimeout(
        () => {
          if (Math.min(this.leftMs, this.budget.leftMs) > 0) {
            this.wait()
            return
          }
          this.controller.abort()
          this.passed.resolve(false)
        },
        // Rounded up, since Node.js cuts a fraction off
        Math.max(Math.ceil(waitMs), 0)
      )
    }
  }

  /**
   * What the broker and database have left
   */
  private get leftMs(): Milliseconds {
    return this.quietSince === undefined
      ? Infinity
      : CLOSE_TIMEOUT_MS - (performance.now() - this.quietSince)
  }
}
