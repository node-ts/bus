/**
 * Thrown by `provision()` when a consumer exists with a setting that would lose messages, and that can't be changed
 */
export class NatsConsumerNotUsable extends Error {
  readonly help: string

  /**
   * @param consumer the consumer that can't be used
   * @param stream the stream it's in
   * @param problem what's wrong with it, which ends the message
   */
  constructor(
    readonly consumer: string,
    readonly stream: string,
    readonly problem: string
  ) {
    super(
      `NatsTransport can't use the consumer ${consumer} of the NATS stream ${stream}: ${problem}`
    )
    this.help = `NATS can't change that. Stop the service, delete the consumer with \`nats consumer rm ${stream} ${consumer}\`, and provision it again. The messages that the service hasn't received yet are lost if no other service handles them.`
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
