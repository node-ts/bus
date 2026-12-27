/**
 * Counts the handlers that are running, so that the time a bus gives its broker and database to answer doesn't include
 * them. Each bus has its own.
 */
export class RunningHandlers {
  private count = 0
  private onChange: (() => void) | undefined
  private readonly wrappers = new WeakSet<object>()

  /**
   * Whether any handler is running
   */
  get isAnyRunning(): boolean {
    return this.count > 0
  }

  /**
   * Leaves out a handler that also waits for the persistence, as a workflow's does. It counts the user's function that it
   * calls instead.
   */
  leaveOut(wrapper: object): void {
    this.wrappers.add(wrapper)
  }

  /**
   * Calls a handler, and counts it while it runs
   * @param handler the handler, as it was registered
   * @param call calls it
   */
  async run<T>(handler: object, call: () => Promise<T> | T): Promise<T> {
    if (this.wrappers.has(handler)) {
      return call()
    }
    this.add(1)
    try {
      return await call()
    } finally {
      this.add(-1)
    }
  }

  /**
   * Has a listener called whenever a handler starts or ends
   * @param listener the only listener, or undefined to remove it
   */
  listen(listener: (() => void) | undefined): void {
    this.onChange = listener
  }

  private add(change: 1 | -1): void {
    this.count += change
    this.onChange?.()
  }
}
