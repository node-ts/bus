/**
 * Thrown when a function in a repository's `publish` map returned something that isn't a message. The compiler finds this,
 * unless the code isn't type checked. Nothing was saved or published.
 */
export class TranslationNotAMessage extends Error {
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
      `${aggregateName} recorded the event "${eventType}", whose function in \`publish\` didn't return a message, so it wasn't saved`
    )
    this.help = `Return a message from "${eventType}" in \`publish\`, such as one made with defineEvent(), and not a promise of one. If no other service should know, use 'private'.`
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
