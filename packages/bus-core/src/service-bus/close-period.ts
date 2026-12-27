import { RunningHandlers } from '../handler/running-handlers'
import { Milliseconds } from '../util'

/**
 * How long a bus that's being disposed waits for its broker and database. It's over 20 s, the longest an SQS long poll
 * can take: ending one early could hide a message until its visibility timeout, and count a failed attempt. It's under
 * 30 s, which is how long Kubernetes gives a process to end by default.
 */
const CLOSE_TIMEOUT_MS: Milliseconds = 25_000

/**
 * The time a bus gives its broker and database to answer, once it's being disposed. It doesn't pass while a handler runs,
 * and starts again when the last one ends.
 */
export class ClosePeriod {
  private readonly controller = new AbortController()
  private readonly passed = Promise.withResolvers<false>()
  private timeout: NodeJS.Timeout | undefined

  constructor(private readonly runningHandlers: RunningHandlers) {
    runningHandlers.listen(() => this.restart())
    this.restart()
  }

  /**
   * Aborted once it has passed
   */
  get signal(): AbortSignal {
    return this.controller.signal
  }

  /**
   * Waits for work until it has passed
   * @param work what to wait for, which must not reject
   * @returns whether the work was done in time
   */
  async allows(work: Promise<unknown>): Promise<boolean> {
    return Promise.race([work.then(() => true), this.passed.promise])
  }

  /**
   * Ends it, once everything is closed
   */
  end(): void {
    clearTimeout(this.timeout)
    this.runningHandlers.listen(undefined)
  }

  private restart(): void {
    clearTimeout(this.timeout)
    if (this.signal.aborted || this.runningHandlers.isAnyRunning) {
      return
    }
    this.timeout = setTimeout(() => {
      this.controller.abort()
      this.passed.resolve(false)
    }, CLOSE_TIMEOUT_MS)
  }
}
