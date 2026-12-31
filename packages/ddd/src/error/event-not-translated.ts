/**
 * Thrown when an aggregate recorded an event that its repository's `publish` map doesn't have. The compiler finds this,
 * unless the code isn't type checked. Nothing was saved or published.
 */
export class EventNotTranslated extends Error {
  readonly help: string

  /**
   * @param aggregateName the repository's name for the aggregate
   * @param eventType the `type` of the event
   */
  constructor(
    readonly aggregateName: string,
    readonly eventType: string
  ) {
    super(
      `${aggregateName} recorded the event "${eventType}", which its repository doesn't know, so it wasn't saved`
    )
    this.help = `Add "${eventType}" to \`publish\` in defineRepository(): a function that turns it into a message, or 'private' if no other service should know.`
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
