import { summarizeError } from '../../util/error-text'

/**
 * Thrown when at least one handler or workflow handler fails for a message, or the transport refuses a message they
 * sent, so the bus' recoverability policy decides whether the message is retried or dead-lettered. Each error is listed
 * in `message` and kept in `rejections`: those the handlers threw, then that of the first message that was refused. With
 * a refusal, they include what `bus.transaction()` work in a handler threw, even if the handler caught it. The `cause`
 * is the error itself when there's one, or an `AggregateError` of all of them.
 */
export class HandlerDispatchRejected extends Error {
  readonly help: string

  /**
   * @param rejections All errors thrown by handlers for the message, then that of the first message that was refused
   */
  constructor(readonly rejections: Error[]) {
    const count =
      rejections.length === 1 ? '1 error' : `${rejections.length} errors`
    super(
      `Message handling failed with ${count}, so the recoverability policy will retry or dead-letter the message: ` +
        rejections.map(summarizeError).join('; '),
      {
        cause:
          rejections.length === 1
            ? rejections[0]
            : new AggregateError(rejections)
      }
    )
    this.help =
      'Each error is in `rejections`. Fix the failing handler, or call `ctx.failMessage()` from it to send a' +
      ' message that can never succeed straight to the dead letter queue.'

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
