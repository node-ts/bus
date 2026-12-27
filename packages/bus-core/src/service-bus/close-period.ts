import { Milliseconds } from '../util'
import { WorkInProgress } from './work-in-progress'

/**
 * How long a bus that's being stopped or disposed waits for its broker and database. It's over 20 s, the longest an SQS
 * long poll can take: ending one early could hide a message until its visibility timeout, and count a failed attempt. It's
 * under 30 s, which is how long Kubernetes gives a process to end by default.
 */
const CLOSE_TIMEOUT_MS: Milliseconds = 25_000

/**
 * The time a bus gives its broker and database to answer, once it's being stopped or disposed. It starts when none of the
 * user's code that had begun by then is running.
 */
export class ClosePeriod {
  private readonly controller = new AbortController()
  private readonly passed = Promise.withResolvers<false>()
  private readonly ended = Promise.withResolvers<void>()
  private readonly stopFollowing: () => void
  private timeout: NodeJS.Timeout | undefined

  constructor(workInProgress: WorkInProgress) {
    this.stopFollowing = workInProgress.follow((count, isUserCodeRunning) => {
      if (!count) {
        this.ended.resolve()
      }
      if (isUserCodeRunning) {
        clearTimeout(this.timeout)
        this.timeout = undefined
      } else {
        this.timeout ??= setTimeout(() => {
          this.controller.abort()
          this.passed.resolve(false)
        }, CLOSE_TIMEOUT_MS)
      }
    })
  }

  /**
   * Aborted once it has passed
   */
  get signal(): AbortSignal {
    return this.controller.signal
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
  }
}
