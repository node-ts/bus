/**
 * Thrown by a repository's `change()` when someone else saved the aggregate since it was loaded. Nothing was saved or
 * published. The bus retries a message that fails with it, even if its handler catches the error, and the retry gets the
 * aggregate as it is then. Nothing retries `bus.transaction()`, so call that again, or answer an HTTP request with a 409.
 *
 * The id isn't in the text or among the properties that a logger writes, since ids can come from a user.
 */
export class AggregateChangedConcurrently extends Error {
  readonly help =
    'The id is in `aggregateId`. Run the whole transaction again, which loads the aggregate as it is now. The bus does so by itself for a message.'

  readonly #aggregateId: string | number

  /**
   * @param aggregateName the repository's name for the aggregate
   * @param aggregateId the id of the aggregate
   */
  constructor(
    readonly aggregateName: string,
    aggregateId: string | number
  ) {
    super(`${aggregateName} was saved by someone else since it was loaded`)
    this.#aggregateId = aggregateId
    Object.setPrototypeOf(this, new.target.prototype)
  }

  /**
   * The id of the aggregate
   */
  get aggregateId(): string | number {
    return this.#aggregateId
  }
}
