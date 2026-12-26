/**
 * Why a record in a Lambda batch couldn't be read, such as malformed JSON, or an S3 notification sent straight to the
 * queue. Only that record fails: the others in the batch are still handled.
 */
export class UnreadableSqsRecord extends Error {
  readonly help: string

  /**
   * @param messageId the SQS message id of the record
   * @param cause what reading the record threw
   */
  constructor(
    readonly messageId: string,
    readonly cause: unknown
  ) {
    super(
      `SQS record ${messageId} can't be read: ${
        cause instanceof Error ? cause.message : String(cause)
      }`
    )
    this.help =
      "It fails the same way each time it's delivered, until SQS moves it to the queue's dead letter queue after `maxReceiveCount` receives. Check that the queue has a redrive policy, which `bus provision` sets, and that only a bus, or an SNS topic without raw message delivery, sends to it."

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
