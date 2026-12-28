/**
 * The error recorded in the failure metadata of a message that was delivered too many times in a row without being
 * settled (see `withAbandonedMessageLimit()`). It's never thrown to your code.
 */
export class MessageAbandoned extends Error {
  /**
   * @param messageName `$name` of the message that was abandoned
   * @param abandonedDeliveries how many deliveries in a row ended without the message being settled
   */
  constructor(
    readonly messageName: string,
    readonly abandonedDeliveries: number
  ) {
    // The failure metadata only keeps the message of an error, so it includes the help
    super(
      `Message ${messageName} was delivered ${abandonedDeliveries} times in a row without being settled, so it was moved to the dead letter queue. ` +
        "Its handler may stop the process, such as by running out of memory, or take longer than the transport's visibility or consumer timeout. " +
        'The cause may also be something else that kept stopping the process while it held this message. ' +
        'Check why the process stopped, or which handler was still running, just before failedAt. ' +
        "If this message wasn't the cause, replay it."
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
