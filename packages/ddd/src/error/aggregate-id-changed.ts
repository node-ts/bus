/**
 * Thrown when a change gives an aggregate another id: by `record()`, or by a repository's `change()`. Saving it could
 * overwrite another aggregate, so nothing was saved or published.
 */
export class AggregateIdChanged extends Error {
  readonly help =
    'Leave `id` out of what you give record(). A function returns a state made from the one it was given, such as `{ ...state, status }`. To create another aggregate, use add().'

  /**
   * @param aggregateName the repository's name for the aggregate
   */
  constructor(readonly aggregateName: string) {
    super(`A change gave ${aggregateName} another id, so it wasn't saved`)
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
