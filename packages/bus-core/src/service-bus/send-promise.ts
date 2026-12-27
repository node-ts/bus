import type { UnawaitedSends } from './unawaited-sends'

/**
 * The promise of a send made while a message is handled, which knows whether anything has used it. `await`, `return`,
 * `catch()`, `finally()` and `Promise.all()` all call its `then()`.
 *
 * The promise `then()` returns is one too, so `ctx.send(message).then(log)` is noticed when that isn't awaited either.
 */
export class SendPromise<TResult = void> extends Promise<TResult> {
  private sends: UnawaitedSends | undefined

  /**
   * Reports the promise to `sends` until something uses it
   */
  trackIn(sends: UnawaitedSends): this {
    this.sends = sends
    // Promise's own then(), since this isn't a use of it
    const onSettled = super.then.bind(this)
    sends.add(this, onSettled)
    return this
  }

  then<TFulfilled = TResult, TRejected = never>(
    onFulfilled?:
      ((value: TResult) => TFulfilled | PromiseLike<TFulfilled>) | null,
    onRejected?: ((reason: any) => TRejected | PromiseLike<TRejected>) | null
  ): Promise<TFulfilled | TRejected> {
    // Promise's own then() creates it with this class
    const next = super.then(onFulfilled, onRejected) as SendPromise<
      TFulfilled | TRejected
    >
    if (!this.sends) {
      return next
    }
    this.sends.used(this)
    return next.trackIn(this.sends)
  }
}
