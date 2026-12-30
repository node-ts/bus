/**
 * Thrown when SQS didn't answer a request about the dead letters
 */
export class SqsNotAnswering extends Error {
  readonly help =
    'Check that SQS is reachable. Dead letters that were taken from the queue are back within five minutes.'

  /**
   * @param timeoutMs how long it had, in milliseconds
   */
  constructor(readonly timeoutMs: number) {
    super(`SQS didn't answer within ${timeoutMs / 1_000} seconds`)

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
