/**
 * Thrown by a transport when it's asked to send a message straight to a return address where it finds no queue.
 * Retrying can't fix it, so the default recoverability policy dead-letters the message being handled.
 *
 * It doesn't hold the address, since whoever sent the message chose it. Read it from the `replyTo` attribute of the
 * dead-lettered message.
 */
export class EndpointNotFound extends Error {
  readonly help: string

  /**
   * @param transportName the name of the transport, such as `SqsTransport`
   * @param transportError the transport's own error, if it had one. Leave it out if it names the address.
   */
  constructor(
    readonly transportName: string,
    readonly transportError?: unknown
  ) {
    super(
      `${transportName} found no queue at the return address of the message being replied to`
    )
    this.help = `The address is the replyTo attribute of that message, or the destination of a stored reply. Check that the endpoint that sent it is deployed, that its queue exists, and that ${transportName} can reach it, such as the same broker, or an account and region it has access to. A transport that keeps its queues in memory can only reach its own.`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
