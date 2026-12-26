/**
 * Thrown when Service Bus doesn't confirm an operation on a received message in time, such as while the connection
 * is down. It may still have been carried out.
 */
export class AzureServiceBusOperationTimedOut extends Error {
  readonly help: string

  /**
   * @param operation what was being done, such as `complete the message`
   * @param timeoutMs how long the transport waited, in milliseconds
   */
  constructor(
    readonly operation: string,
    readonly timeoutMs: number
  ) {
    super(`Service Bus didn't ${operation} within ${timeoutMs} ms`)
    this.help = `Check the connection to the namespace. A message that wasn't settled is delivered again once its lock expires, so its handler may run twice. The client can keep renewing the lock for up to maxAutoLockRenewalDurationInMs (5 minutes by default), so that can take that long.`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
