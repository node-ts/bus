/**
 * Thrown by `NatsTransport` when no server answers the JetStream API, so it can't provision or check what the bus needs
 */
export class NatsJetStreamNotAvailable extends Error {
  readonly help =
    'JetStream is off by default. Start the server with `-js`, or with a `jetstream` block in its configuration, and enable it for the account that the transport connects as. In a cluster, it also needs most of its servers to be running, and takes a while to answer after they start: try again then.'

  /**
   * @param cause the last error of the NATS client
   */
  constructor(readonly cause: unknown) {
    super(
      "NatsTransport needs JetStream, but the NATS server didn't answer its API"
    )
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
