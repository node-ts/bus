/**
 * Thrown by `NatsTransport` when it connects, if the server doesn't accept its credentials, or gets none and needs some
 */
export class NatsAuthenticationFailed extends Error {
  readonly help =
    'Check the credentials in the `connection` option of NatsTransport: `user` and `pass`, `token`, or `authenticator` with one of the authenticators of @nats-io/transport-node, such as credsAuthenticator() for a .creds file. A user and password in the address of `servers` are ignored. The log of the NATS server says why it refused them.'

  /**
   * @param cause the error of the NATS client
   */
  constructor(readonly cause: unknown) {
    super("NATS didn't accept the credentials of NatsTransport")
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
