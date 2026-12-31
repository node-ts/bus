/**
 * Thrown by `provision()` when the cluster has too few servers with JetStream to keep as many copies of a stream as
 * `replicas` asks for
 */
export class NatsReplicasNotAvailable extends Error {
  readonly help: string

  /**
   * @param stream the stream that couldn't be created
   * @param replicas how many copies it was to have
   * @param cause the error of the NATS server
   */
  constructor(
    readonly stream: string,
    readonly replicas: number,
    readonly cause: unknown
  ) {
    super(
      `NatsTransport can't create the NATS stream ${stream} with ${replicas} replicas, since too few servers can hold one`
    )
    this.help = `Start enough servers with JetStream and free storage, or set \`replicas\` in the NatsTransport configuration to how many there are. It's 3 by default in a cluster, and has to be 1 without one.`
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
