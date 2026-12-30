/**
 * One delivery of a message, for as long as it's being handled: the signal that tells its handlers to stop
 */
export class MessageLease {
  private readonly controller = new AbortController()

  /**
   * What `ctx.signal` is
   */
  get signal(): AbortSignal {
    return this.controller.signal
  }

  /**
   * Tells the handlers to stop. Only the first reason counts.
   */
  abort(reason: Error): void {
    this.controller.abort(reason)
  }
}
