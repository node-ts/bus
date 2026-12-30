/**
 * Thrown when a dead letter was taken from its queue too long ago to replay or remove it. SQS shows it to others again
 * after five minutes, and may then not let it be deleted, so replaying it could repeat it. It's still there.
 */
export class SqsDeadLetterHeldTooLong extends Error {
  readonly help =
    'Run it again for the rest. Fewer dead letters at once, or a faster connection to SQS, keeps it within the time.'

  /**
   * Tells the bus that the dead letter is as it was
   */
  readonly isDeadLetterUnchanged = true

  /**
   * @param sqsMessageId the id SQS gave the dead letter
   */
  constructor(readonly sqsMessageId: string) {
    super(
      `The dead letter ${sqsMessageId} was taken from its queue over four minutes ago, so SqsTransport left it as it is`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
