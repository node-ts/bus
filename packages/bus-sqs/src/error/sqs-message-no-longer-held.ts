/**
 * Thrown when a message can't be moved to the dead letter queue, because its visibility timeout has ended. SQS has delivered it
 * again, or is about to, so a copy would make two dead letters of it. It's left as it is, and that delivery decides what
 * happens to it.
 */
export class SqsMessageNoLongerHeld extends Error {
  readonly help =
    "If its handler takes long, have it stop on ctx.signal, or raise the limit of withMaxLeaseRenewal(). If every delivery takes too long, the queue's redrive policy moves the message after maxReceiveCount receives."

  /**
   * @param sqsMessageId the id SQS gave the message
   * @param messageId the message's own id, if it has one
   */
  constructor(
    readonly sqsMessageId: string | undefined,
    readonly messageId: string | undefined
  ) {
    super(
      `The visibility timeout of message ${sqsMessageId} ended before it could be moved to the dead letter queue, so SqsTransport left it for SQS to deliver again`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
