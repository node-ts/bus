import { AsyncLocalStorage } from '../util/node-builtins'

interface Work {
  /**
   * Shared by everything that a worker, `receive()` or `transaction()` starts while it's in progress
   */
  readonly origin: object
  readonly isUserCode: boolean
  /**
   * How much of the bus' work it waits for, such as `next()`
   */
  waitingFor: number
}

/**
 * What a bus is doing for its messages and `transaction()` calls, and whether that's running the user's code: middleware,
 * handlers and the work of a `transaction()`. Each bus has its own.
 */
export class WorkInProgress {
  private readonly inProgress = new Set<Work>()
  private readonly current = new AsyncLocalStorage<Work>()
  private readonly listeners = new Set<() => void>()

  /**
   * Calls the user's code
   */
  async runUserCode<T>(userCode: () => Promise<T> | T): Promise<T> {
    return this.run(true, userCode)
  }

  /**
   * Does work of the bus' own, which may call the user's code. Code that asked for it, such as middleware that called
   * `next()`, only waits meanwhile, so it isn't running.
   */
  async runBusWork<T>(busWork: () => Promise<T>): Promise<T> {
    const caller = this.current.getStore() ?? { waitingFor: 0 }
    caller.waitingFor++
    try {
      return await this.run(false, busWork)
    } finally {
      caller.waitingFor--
      this.changed()
    }
  }

  /**
   * Follows what's in progress now and whatever that starts, but nothing that begins separately later
   * @param onChange called now, and whenever any work starts or ends, with how much of what's followed is in progress, and
   * whether that's running the user's code
   * @returns what stops following it
   */
  follow(
    onChange: (count: number, isUserCodeRunning: boolean) => void
  ): () => void {
    const origins = new Set([...this.inProgress].map(({ origin }) => origin))
    const listener = () => {
      const work = [...this.inProgress].filter(w => origins.has(w.origin))
      onChange(
        work.length,
        work.some(({ isUserCode, waitingFor }) => isUserCode && !waitingFor)
      )
    }
    this.listeners.add(listener)
    listener()
    return () => this.listeners.delete(listener)
  }

  private async run<T>(
    isUserCode: boolean,
    call: () => Promise<T> | T
  ): Promise<T> {
    const parent = this.current.getStore()
    const origin = parent && this.inProgress.has(parent) ? parent.origin : {}
    const work: Work = { origin, isUserCode, waitingFor: 0 }
    this.inProgress.add(work)
    this.changed()
    try {
      return await this.current.run(work, call)
    } finally {
      this.inProgress.delete(work)
      this.changed()
    }
  }

  private changed(): void {
    this.listeners.forEach(listener => listener())
  }
}
