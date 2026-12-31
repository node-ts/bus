/**
 * Thrown by `provision()` when a stream it needs exists with settings that would lose messages, or another stream has its
 * subjects. The transport never changes a stream, since other services use it too.
 */
export class NatsStreamNotUsable extends Error {
  readonly help =
    'The transport never changes a stream that exists, since other services may use it. Set a different `prefix` in the NatsTransport configuration of every service, or give the stream the settings it needs, which `nats stream info <stream>` shows. Its retention can only be changed by creating it again, which deletes its messages.'

  /**
   * @param stream the stream that can't be used, or created
   * @param problem what's wrong with it, which ends the message
   * @param cause the error of the NATS server, if it refused to create it
   */
  constructor(
    readonly stream: string,
    readonly problem: string,
    readonly cause?: unknown
  ) {
    super(`NatsTransport can't use the NATS stream ${stream}: ${problem}`)
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
