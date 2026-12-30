/**
 * Thrown when RabbitMQ didn't say that it put back the dead letters that were listed, replayed or removed. It does that
 * itself once the connection ends, so none is lost.
 */
export class RabbitMqDeadLettersNotReturned extends Error {
  readonly help =
    'Any of them can still be there, also those that were replayed or removed, as RabbitMQ may not have deleted them yet. Check that it is reachable and has no memory or disk alarm, then list the dead letters again before replaying any.'

  /**
   * @param queueName the dead letter queue
   * @param cause the error of the broker or the connection
   */
  constructor(
    readonly queueName: string,
    readonly cause: unknown
  ) {
    super(
      `RabbitMqTransport can't tell whether all dead letters are back in ${queueName}${cause instanceof Error ? `: ${cause.message}` : ''}`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
