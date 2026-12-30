import { Milliseconds } from '../../util'

/**
 * Thrown by a send outside a handler, after `stop()` or `dispose()` was called, that the broker, or the database for a
 * delayed message, didn't confirm in the time set with `withShutdownTimeout()`. The message may still arrive.
 */
export class SendTimedOutAtShutdown extends Error {
  readonly help =
    'Check that the broker, or the database for a delayed message, can be reached. The message may still arrive, so give it a messageId of your own if you send it again. Send with withOutbox() and transaction() to have it kept until the broker takes it.'

  /**
   * @param messageName the `$name` of the message
   * @param timeoutMs the time set with `withShutdownTimeout()`
   */
  constructor(
    readonly messageName: string,
    readonly timeoutMs: Milliseconds
  ) {
    super(
      `Sending ${messageName} was not confirmed in what was left of the ${timeoutMs} ms that the bus has to stop. It may still arrive.`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
