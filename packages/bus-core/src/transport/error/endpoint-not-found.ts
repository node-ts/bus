/**
 * Thrown by a transport when it's asked to send a message straight to a return address where it finds no queue.
 * Retrying can't fix it, so the default recoverability policy dead-letters the message being handled.
 *
 * It doesn't hold the address, since whoever sent the message chose it. Read it from the `replyTo` attribute of the
 * dead-lettered message.
 *
 * `bus.replayDeadLetters()` throws it too, when the service's own queue is gone. The dead letters are then still there.
 */
export class EndpointNotFound extends Error {
  readonly help: string

  /**
   * @param transportName the name of the transport, such as `SqsTransport`
   * @param transportError the transport's own error, if it had one. Leave it out if it names the address.
   * @param endpointName the service's own queue, when that's what is missing. The bus sets it, not the transport.
   */
  constructor(
    readonly transportName: string,
    readonly transportError?: unknown,
    readonly endpointName?: string
  ) {
    super(
      endpointName === undefined
        ? `${transportName} found no queue at the return address of the message being replied to`
        : `${transportName} found no queue named ${endpointName} to replay dead letters to`
    )
    this.help =
      endpointName === undefined
        ? `The address is the replyTo attribute of that message, or the destination of a stored reply. Check that the endpoint that sent it is deployed, that its queue exists, and that ${transportName} can reach it, such as the same broker, or an account and region it has access to. A transport that keeps its queues in memory can only reach its own.`
        : `The dead letters are still there. Create the queue, such as with \`bus provision\`, then replay them.`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
