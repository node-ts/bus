/**
 * Thrown by `build()` when `withMaxLeaseRenewal()` was called on a bus that can't renew the messages it handles
 */
export class LeaseRenewalNotSupported extends Error {
  readonly help: string

  /**
   * @param transportName the class name of the transport
   * @param hasReceiver whether the bus gets its messages from a `Receiver`, whose host holds them
   */
  constructor(
    readonly transportName: string,
    readonly hasReceiver: boolean
  ) {
    super(
      hasReceiver
        ? "withMaxLeaseRenewal() can't be used with a Receiver, since its host holds the messages, not the bus"
        : `withMaxLeaseRenewal() can't be used with ${transportName}, which doesn't renew messages for the bus`
    )
    this.help = hasReceiver
      ? "Remove withMaxLeaseRenewal(), and set the queue's visibility timeout above the timeout of the function."
      : 'Remove withMaxLeaseRenewal(), or pass it 0. Set how long a handler may take on the transport or broker instead: maxAutoLockRenewalDurationInMs on AzureServiceBusTransport, or consumer_timeout on RabbitMQ.'

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
