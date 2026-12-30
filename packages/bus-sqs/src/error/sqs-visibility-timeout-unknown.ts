/**
 * Thrown when a bus configured with `withMaxLeaseRenewal()` starts, and the transport can't read the visibility timeout of
 * its queue
 */
export class SqsVisibilityTimeoutUnknown extends Error {
  readonly help =
    "Allow sqs:GetQueueAttributes on the queue, as in the policy that `bus provision` returns, or remove withMaxLeaseRenewal() to handle messages without renewing them. The timeout is read from the queue, since renewing with another one could shorten a message's lease."

  /**
   * @param queueArn the ARN of the service queue
   * @param cause what SQS answered
   */
  constructor(
    readonly queueArn: string,
    cause: unknown
  ) {
    super(
      `Could not read the visibility timeout of ${queueArn}, which withMaxLeaseRenewal() needs`,
      { cause }
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
