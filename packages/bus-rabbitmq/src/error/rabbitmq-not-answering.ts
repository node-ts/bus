/**
 * Thrown when RabbitMQ didn't answer a request about the dead letters, such as because it's frozen, or low on memory
 */
export class RabbitMqNotAnswering extends Error {
  readonly help =
    'Check that RabbitMQ is reachable, and has no memory or disk alarm. While it has one, it takes no messages.'

  /**
   * @param timeoutMs how long it had, in milliseconds
   */
  constructor(readonly timeoutMs: number) {
    super(`RabbitMQ didn't answer within ${timeoutMs / 1_000} seconds`)

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
