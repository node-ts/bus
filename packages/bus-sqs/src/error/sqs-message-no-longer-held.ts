/**
 * Thrown when a message can't be moved to the dead letter queue, because its visibility timeout has ended. SQS has delivered it
 * again, or is about to, so a copy could make two dead letters of it. If the same transport receives it again, it dead-letters it
 * then, without handling it. Otherwise the instance that receives it decides. It's not thrown for a queue without a redrive
 * policy, where the message is copied anyway.
 */
export class SqsMessageNoLongerHeld extends Error {
  readonly help =
    "If its handler takes long, have it stop on ctx.signal, or raise the limit of withMaxLeaseRenewal(). The message is dead-lettered once this instance receives it again, or by the queue's redrive policy after maxReceiveCount receives."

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
