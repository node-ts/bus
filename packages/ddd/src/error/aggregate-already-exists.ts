/**
 * Thrown by a repository's `add()` when there's an aggregate with the same id already, which stays as it is. An HTTP API can
 * answer it with a 409.
 *
 * The id isn't in the text or among the properties that a logger writes, since ids can come from a user.
 */
export class AggregateAlreadyExists extends Error {
  readonly help =
    'The id is in `aggregateId`. To change the aggregate that is there, use change().'

  readonly #aggregateId: string | number

  /**
   * @param aggregateName the repository's name for the aggregate
   * @param aggregateId the id of the aggregate
   */
  constructor(
    readonly aggregateName: string,
    aggregateId: string | number
  ) {
    super(`There's already a ${aggregateName} with this id`)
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
