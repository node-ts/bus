import { Milliseconds } from '@node-ts/bus-core'

/**
 * How long until what was seen counts half as much, so that it follows handlers that become slower or faster
 */
const HALF_LIFE_MS: Milliseconds = 2_000

/**
 * How little may be left of what was seen before it says nothing
 */
const MIN_FINISHED = 0.001

/**
 * Works out how many messages the workers get through, from how long they take before they ask for the next one. It doesn't
 * matter to it whether they had to wait for messages. Those that are still handled count too, so a handler that hangs shows.
 */
export class WorkerPace {
  /**
   * How many workers have a message
   */
  busy = 0
  private busyMs = 0
  private finished = 0
  private updatedAt = 0

  /**
   * @param now gets the time in milliseconds
   */
  constructor(private readonly now = () => performance.now()) {}

  /**
   * Notes that a worker was given a message
   */
  given(): void {
    this.update()
    this.busy++
  }

  /**
   * Notes that a worker asks for a message, which means that it's done with the one it had, if any
   */
  asked(): void {
    if (this.busy) {
      this.update()
      this.busy--
      this.finished++
    }
  }

  /**
   * How many messages a number of workers get through in a time, or 0 if that isn't known yet
   */
  countIn(durationMs: Milliseconds, workerCount: number): number {
    this.update()
    return this.finished < MIN_FINISHED
      ? 0
      : (workerCount * durationMs * this.finished) / Math.max(1, this.busyMs)
  }

  private update(): void {
    const now = this.now()
    // While nothing is handled there's nothing to learn, so what's known stays
    if (this.busy) {
      const elapsedMs = now - this.updatedAt
      const kept = 0.5 ** (elapsedMs / HALF_LIFE_MS)
      this.busyMs = this.busyMs * kept + this.busy * elapsedMs
      this.finished *= kept
    }
    this.updatedAt = now
  }
}
