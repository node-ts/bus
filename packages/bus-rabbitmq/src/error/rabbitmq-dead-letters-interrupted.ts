/**
 * Thrown when RabbitMQ no longer answers for the dead letters that were listed, replayed or removed, such as when the
 * connection was lost, or it's frozen. It puts back all that were held, so none is lost.
 */
export class RabbitMqDeadLettersInterrupted extends Error {
  readonly help =
    'Any of them can still be in the dead letter queue, also those that were just replayed or removed, as RabbitMQ may not have deleted them yet. Check that it is reachable, has no memory or disk alarm, and still has the queue. Then list the dead letters again before replaying any.'

  /**
   * @param queueName the dead letter queue
   * @param isDeadLetterUnchanged tells the bus that the dead letter in hand is as it was
   * @param cause the error of the broker or the connection, if there was one
   */
  constructor(
    readonly queueName: string,
    readonly isDeadLetterUnchanged: boolean,
    readonly cause?: unknown
  ) {
    super(
      `RabbitMqTransport was cut off from the dead letters in ${queueName}${cause instanceof Error ? `: ${cause.message}` : ''}`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
