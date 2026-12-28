/**
 * Thrown when Service Bus doesn't answer in time, such as while the connection is down: to an operation on a received
 * message, which may still have been carried out, or when opening the link to send a message, which isn't sent then.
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
    this.help = `Check the connection to the namespace, and whether Service Bus is throttling it. A message that wasn't settled is delivered again, so its handler may run twice. After a retry that wasn't accepted in time, that's at once. Otherwise it's once the message's lock expires, which the client can keep renewing for up to maxAutoLockRenewalDurationInMs (5 minutes by default).`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
