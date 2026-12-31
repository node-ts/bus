import { Milliseconds } from '@node-ts/bus-core'

/**
 * Thrown when Pub/Sub doesn't answer a request in time. Pub/Sub may still have done what was asked.
 */
export class GooglePubSubOperationTimedOut extends Error {
  /**
   * @param operation what the request was for, such as `acknowledge the message`
   * @param timeoutMs how long it was waited for
   */
  constructor(
    readonly operation: string,
    readonly timeoutMs: Milliseconds
  ) {
    super(`Pub/Sub took longer than ${timeoutMs} ms to ${operation}`)

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
