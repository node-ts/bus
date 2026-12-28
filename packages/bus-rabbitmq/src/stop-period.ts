import { Milliseconds } from '@node-ts/bus-core'

/**
 * The least time a copy of a received message gets to be confirmed once the transport is stopping
 */
const MIN_COPY_MS: Milliseconds = 1_000

/**
 * The time that work in progress gets once the transport stops: retries and dead letters being copied, and messages that
 * wait for the topology. It begins with `stop()`, and `start()` resets it.
 */
export class StopPeriod {
  private stopping = new AbortController()
  private stoppedAt = 0
  private timeout: NodeJS.Timeout | undefined
  private hasPassed = false

  /**
   * @param timeoutMs how long it takes
   */
  constructor(private readonly timeoutMs: Milliseconds) {}

  /**
   * Aborted when the transport stops. Starting it again replaces it, so read it each time.
   */
  get signal(): AbortSignal {
    return this.stopping.signal
  }

  /**
   * Whether it has passed, so messages can't wait for the topology any longer
   */
  get isOverdue(): boolean {
    return this.hasPassed
  }

  /**
   * Begins it, when the transport stops
   * @param onOverdue called once it has passed, unless the transport starts or disconnects first
   */
  begin(onOverdue: () => void): void {
    this.stoppedAt = Date.now()
    this.stopping.abort()
    clearTimeout(this.timeout)
    this.timeout = setTimeout(() => {
      this.hasPassed = true
      onOverdue()
    }, this.timeoutMs)
    // Whatever waits for it needs the connection, which keeps the process running
    this.timeout.unref()
  }

  /**
   * Ends it, when the transport starts again
   */
  reset(): void {
    this.stopping = new AbortController()
    clearTimeout(this.timeout)
    this.hasPassed = false
  }

  /**
   * Leaves it as it is, when the transport disconnects: if it hasn't passed by then, it never does
   */
  freeze(): void {
    clearTimeout(this.timeout)
  }

  /**
   * When to stop waiting for a copy of a message, as a timestamp in milliseconds
   * @param startedAt when the copy began
   * @param waitsForTopology whether the copy may be waiting for the topology. If so, it's replaced by another copy once
   * the time has passed, which needs time too.
   */
  deadline(startedAt: number, waitsForTopology: boolean): number {
    return waitsForTopology
      ? Math.max(
          this.stoppedAt + 2 * this.timeoutMs,
          startedAt + this.timeoutMs
        )
      : Math.max(this.stoppedAt + this.timeoutMs, startedAt + MIN_COPY_MS)
  }
}
