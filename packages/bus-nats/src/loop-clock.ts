import { Milliseconds } from '@node-ts/bus-core'

/**
 * Knows how far behind the process may be with reading what has arrived. A handler that keeps the CPU busy has messages wait
 * in the socket, which NATS already counts as delivered.
 */
export class LoopClock {
  private timer: NodeJS.Timeout | undefined
  private last = performance.now()
  private previous = this.last

  /**
   * @param intervalMs how often it looks, which is how exact it is
   */
  start(intervalMs: Milliseconds): void {
    this.stop()
    this.last = this.previous = performance.now()
    this.timer = setInterval(() => {
      this.previous = this.last
      this.last = performance.now()
    }, intervalMs)
    this.timer.unref()
  }

  stop(): void {
    clearInterval(this.timer)
  }

  /**
   * The earliest that something which is read now can have arrived, on the clock of `performance.now()`. After a time in
   * which the process was busy, its timers run before it reads, so the last one doesn't tell.
   */
  get earliestArrival(): number {
    return this.previous
  }
}
