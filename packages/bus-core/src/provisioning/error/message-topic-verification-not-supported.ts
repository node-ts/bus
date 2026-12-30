/**
 * Thrown by `bus.initialize()` when the bus is configured with `withResourceVerification({ sentMessages: true })`, and its
 * transport has a topic or exchange for each message but can't check that they exist, because it doesn't implement
 * `Transport.findMissingMessageTopics`
 */
export class MessageTopicVerificationNotSupported extends Error {
  readonly help: string

  /**
   * @param transportName the class name of the transport, such as `MyTransport`
   */
  constructor(readonly transportName: string) {
    super(
      `${transportName} can't check that the topics of the messages the bus sends exist, as withResourceVerification({ sentMessages: true }) asks for`
    )
    this.help = `Upgrade the package of ${transportName} to a version that implements findMissingMessageTopics(), or implement it if the transport is your own. To start without the check, remove sentMessages from withResourceVerification().`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
