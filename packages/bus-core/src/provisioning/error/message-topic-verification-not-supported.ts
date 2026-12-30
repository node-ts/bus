/**
 * Thrown by `bus.initialize()` when the bus is configured with `withResourceVerification({ sentMessages: true })` or `withSchedule()`, and its
 * transport has a topic or exchange for each message but can't check that they exist, because it doesn't implement
 * `Transport.findMissingMessageTopics`
 */
export class MessageTopicVerificationNotSupported extends Error {
  readonly help: string

  /**
   * @param transportName the class name of the transport, such as `MyTransport`
   * @param isRequested whether the setting asks for the check, or else the bus has schedules, whose topics are always checked
   */
  constructor(
    readonly transportName: string,
    readonly isRequested = true
  ) {
    super(
      isRequested
        ? `${transportName} can't check that the topics of the messages the bus sends exist, as withResourceVerification({ sentMessages: true }) asks for`
        : `${transportName} can't check that the topics of the messages of the bus' schedules exist`
    )
    this.help = `Upgrade the package of ${transportName} to a version that implements findMissingMessageTopics(), or implement it if the transport is your own. To start without the check, ${isRequested ? 'remove sentMessages from withResourceVerification()' : 'configure the bus with withResourceVerification(false)'}.`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
