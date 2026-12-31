/**
 * Thrown by a repository when it's given something other than an aggregate, or the function given to `change()` returned
 * something else than a state and its events. The compiler finds this, unless the code isn't type checked. Nothing was saved
 * or published.
 */
export class ChangeResultInvalid extends Error {
  readonly help =
    'Return both from the function that changes it, such as `{ state: { ...order, status }, events: [{ type: "OrderPaid" }] }`. If nothing changed, return the state it was given, and `events: []`.'

  /**
   * @param aggregateName the repository's name for the aggregate
   */
  constructor(readonly aggregateName: string) {
    super(
      `A change to ${aggregateName} has no \`state\` and \`events\`, so it wasn't saved`
    )
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
