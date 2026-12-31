/**
 * Thrown by `NatsTransport` when its user isn't allowed to publish or subscribe to a subject it needs
 */
export class NatsPermissionDenied extends Error {
  readonly help: string

  /**
   * @param operation what the user isn't allowed to do
   * @param subject the subject to allow it for
   * @param cause the error of the NATS client. Left out if it names the return address of a message.
   */
  constructor(
    readonly operation: 'publish' | 'subscribe',
    readonly subject: string,
    readonly cause?: unknown
  ) {
    super(
      `The user that NatsTransport connects as isn't allowed to ${operation} to ${subject}`
    )
    this.help = `Allow it in the permissions of the user. \`bus provision <module> --permissions\` prints all those a service needs. Provisioning, pruning and dead letters need more, which are listed at https://node-ts.github.io/bus/transports/nats#permissions.`
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
