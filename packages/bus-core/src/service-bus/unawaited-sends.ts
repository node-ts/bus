import { setImmediate } from 'node:timers/promises'
import { SendPromise } from './send-promise'

/**
 * The sends made while a message is handled, or while the work of a `transaction()` runs, whose promises nothing has
 * used, such as with a missing `await`. If one is rejected, nothing sees its error. For any other promise that's an
 * unhandled rejection, which ends the process, and whoever sent the message being handled may have caused it.
 *
 * While it's open, it keeps the errors of those that were rejected, so the message can fail with them. After that it
 * reports them as they're rejected.
 */
export class UnawaitedSends {
  private isOpen = true
  private readonly unused = new Set<SendPromise<any>>()
  private readonly errors = new Map<SendPromise<any>, unknown>()

  /**
   * @param onLateFailure called with the error of a send that's rejected once it's closed, and still unused
   */
  constructor(private readonly onLateFailure: (error: unknown) => void) {}

  /**
   * Creates one that's closed from the start, for sends made when nothing is left to fail
   */
  static closed(onLateFailure: (error: unknown) => void): UnawaitedSends {
    const sends = new UnawaitedSends(onLateFailure)
    sends.isOpen = false
    return sends
  }

  /**
   * Gives a send a promise that's tracked until something uses it
   */
  track(sending: Promise<void>): Promise<void> {
    return new SendPromise<void>((resolve, reject) => {
      sending.then(resolve, reject)
    }).trackIn(this)
  }

  /**
   * @param promise a promise nothing has used yet
   * @param onSettled its `then()`, which doesn't count as using it
   */
  add<TResult>(
    promise: SendPromise<TResult>,
    onSettled: Promise<TResult>['then']
  ): void {
    this.unused.add(promise)
    // This also handles the rejection, so it never ends the process
    void onSettled(
      () => this.unused.delete(promise),
      (error: unknown) => this.rejected(promise, error)
    )
  }

  /**
   * Stops tracking a promise, since whatever used it gets its error
   */
  used(promise: SendPromise<any>): void {
    this.unused.delete(promise)
    this.errors.delete(promise)
  }

  /**
   * Closes it, and gets the errors of the sends that were rejected and are still unused. A send that's only just been
   * made is given until the end of this turn of the event loop to be rejected.
   */
  async close(): Promise<unknown[]> {
    if (this.unused.size > 0) {
      await setImmediate()
    }
    this.isOpen = false
    // then() called twice on one send makes two promises with its error
    return [...new Set(this.errors.values())]
  }

  private rejected(promise: SendPromise<any>, error: unknown): void {
    if (!this.unused.has(promise)) {
      return
    }
    if (this.isOpen) {
      this.errors.set(promise, error)
      return
    }
    // As long as Node.js waits for a rejection to be handled, at least
    void setImmediate().then(() => {
      if (this.unused.delete(promise)) {
        this.onLateFailure(error)
      }
    })
  }
}
