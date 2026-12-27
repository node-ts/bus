import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * Knows whether any of the user's code is running: middleware, handlers and the work of a `transaction()`. The time a bus
 * gives its broker and database to answer doesn't include it. Each bus has its own.
 */
export class RunningUserCode {
  private readonly running = new Set<object>()
  private readonly current = new AsyncLocalStorage<{ hasEnded: boolean }>()
  private onChange: (() => void) | undefined

  get isAnyRunning(): boolean {
    return this.running.size > 0
  }

  /**
   * Calls the user's code, which is running until it settles
   */
  async run<T>(userCode: () => Promise<T> | T): Promise<T> {
    const call = { hasEnded: false }
    this.setRunning(call, true)
    try {
      return await this.current.run(call, userCode)
    } finally {
      call.hasEnded = true
      this.setRunning(call, false)
    }
  }

  /**
   * Does the bus' own work, such as when middleware calls `next()`. The code that called it only waits for it, so it isn't
   * running meanwhile.
   */
  async leaveOut<T>(work: () => Promise<T>): Promise<T> {
    const caller = this.current.getStore()
    if (!caller) {
      return work()
    }
    this.setRunning(caller, false)
    try {
      return await work()
    } finally {
      // It may not have waited, such as middleware that gives up on next()
      this.setRunning(caller, !caller.hasEnded)
    }
  }

  /**
   * Has a listener called whenever code starts or ends
   * @param listener the only listener, or undefined to remove it
   */
  listen(listener: (() => void) | undefined): void {
    this.onChange = listener
  }

  private setRunning(call: object, isRunning: boolean): void {
    if (isRunning) {
      this.running.add(call)
    } else {
      this.running.delete(call)
    }
    this.onChange?.()
  }
}
