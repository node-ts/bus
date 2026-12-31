/**
 * Thrown by a read when NATS keeps ending the transport's requests for messages, or stops answering them. The bus reads
 * again.
 */
export class NatsReceiveFailed extends Error {
  readonly help =
    'Check that the NATS server can be reached, and in a cluster, that most of the servers that hold the stream are running. If the reason names a limit, such as "Exceeded MaxRequestBatch", remove it from the consumer.'

  /**
   * @param reason what the server said, or that it didn't
   */
  constructor(readonly reason: string) {
    super(`NATS ended a request for messages: ${reason}`)
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
