/**
 * Why `prune()` left a subscription as it is: messages that arrived through it are still waiting for this service, and
 * removing it would delete them
 */
export class NatsMessagesUnread extends Error {
  readonly help: string

  /**
   * @param subject the subject of the messages
   * @param stream the stream they're in
   * @param consumer the consumer of this service in it
   * @param unreadMessages the most of them that can be waiting. NATS only counts those of all a consumer's subjects.
   * @param otherSubjects the subjects that the consumer still needs
   */
  constructor(
    readonly subject: string,
    readonly stream: string,
    readonly consumer: string,
    readonly unreadMessages: number,
    otherSubjects: string[]
  ) {
    super(
      `Up to ${unreadMessages} message${unreadMessages === 1 ? '' : 's'} of ${subject} ${unreadMessages === 1 ? 'is' : 'are'} still waiting for this service, and removing the subscription would delete ${unreadMessages === 1 ? 'it' : 'them'}. It was left as it is.`
    )
    const command = otherSubjects.length
      ? `nats consumer edit ${stream} ${consumer} ${otherSubjects.map(other => `--filter '${other}'`).join(' ')}`
      : `nats consumer rm ${stream} ${consumer}`
    this.help = `Let the service receive them, then prune again. A version with a handler for them handles them, and one without dead-letters them. To delete them unread instead, run \`${command}\`.`
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
