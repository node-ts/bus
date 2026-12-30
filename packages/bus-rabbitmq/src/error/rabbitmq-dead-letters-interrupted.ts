/**
 * Thrown when the channel that holds the dead letters closed while they were listed, replayed or removed, such as when the
 * connection was lost, or RabbitMQ stopped answering. It puts back all that the channel held, so none is lost.
 */
export class RabbitMqDeadLettersInterrupted extends Error {
  readonly help =
    'Check that RabbitMQ is reachable and the dead letter queue still exists. Then list the dead letters again before replaying any: if RabbitMQ crashed, those that were just replayed or removed can be back.'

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
      `RabbitMqTransport lost its channel to the dead letters in ${queueName}${cause instanceof Error ? `: ${cause.message}` : ''}`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
