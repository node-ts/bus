/**
 * Thrown by a repository's `change()` when there's no aggregate with the id it was given. An HTTP API can answer it with a 404.
 *
 * The id isn't in the text or among the properties that a logger writes, since ids can come from a user.
 */
export class AggregateNotFound extends Error {
  readonly help =
    'The id is in `aggregateId`. If the aggregate may not have been saved yet, let the bus retry the message.'

  readonly #aggregateId: string | number

  /**
   * @param aggregateName the repository's name for the aggregate
   * @param aggregateId the id of the aggregate
   */
  constructor(
    readonly aggregateName: string,
    aggregateId: string | number
  ) {
    super(`There's no ${aggregateName} with this id`)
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
