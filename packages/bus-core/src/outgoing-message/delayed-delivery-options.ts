/**
 * How a bus takes part in delayed delivery, set with `withDelayedDelivery()`
 */
export interface DelayedDeliveryOptions {
  /**
   * Whether the bus sends the scheduled messages in its persistence once they're due, once it's started. A bus with
   * this off still schedules messages with `deliverAfter` and `deliverAt`, for another bus on the same persistence to
   * send, such as a dedicated scheduler. Send-only buses and buses with a receiver never send scheduled messages.
   * @default true
   */
  dispatch?: boolean | undefined

  /**
   * How many times the transport may refuse a stored message before it's parked: kept, but not sent again until it's
   * replayed with `bus failed replay` from @node-ts/bus-cli or `bus.replayParkedMessages()`. It has to be a whole number
   * of 1 or more. Tries end up 5 minutes apart, so 300 takes about a day. Less than 100, about 8 hours, gives little time
   * to fix what's wrong, such as to deploy a service whose queue is missing.
   *
   * Only an error in which the transport says that the message or its address is at fault counts: `EndpointNotFound`,
   * `MessageNotSendable` or `ReturnAddressInvalid`. A message that fails in any other way, such as while the broker is
   * down, is retried for as long as it's stored.
   *
   * It needs a persistence that can park messages, such as `PostgresPersistence` or `MongodbPersistence`, provisioned
   * again with this set, and it's the bus that sends the stored messages that needs it.
   * @default undefined, which never parks a message
   */
  parkAfterRefusals?: number | undefined
}
