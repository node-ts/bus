/**
 * Thrown by a repository's `change()` when the state has another id than the one that was loaded. Saving it could
 * overwrite another aggregate, so nothing was saved or published.
 */
export class AggregateIdChanged extends Error {
  readonly help =
    'Return a state made from the one you were given, such as `{ ...state, status }`. To create another aggregate, use add().'

  /**
   * @param aggregateName the repository's name for the aggregate
   */
  constructor(readonly aggregateName: string) {
    super(`A change gave ${aggregateName} another id, so it wasn't saved`)
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
