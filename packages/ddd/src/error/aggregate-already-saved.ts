/**
 * Thrown when an aggregate records an event after its repository has saved it, or failed to. The event would be lost, since
 * nothing saves the aggregate again. What was saved before stays.
 */
export class AggregateAlreadySaved extends Error {
  readonly help =
    "Call the aggregate's methods before add(), or inside the function given to change(), and don't keep it for later. Don't call them after an await."

  /**
   * @param aggregateName the name of the aggregate's class
   */
  constructor(readonly aggregateName: string) {
    super(
      `${aggregateName} was changed after its repository had saved it, or tried to, so the change would be lost`
    )
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
