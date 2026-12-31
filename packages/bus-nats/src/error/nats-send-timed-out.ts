import { Milliseconds } from '@node-ts/bus-core'

/**
 * Thrown when NATS didn't confirm a message in time: one that the bus has stored, a reply, or a copy of a received message to
 * retry or dead-letter it with. Nothing is lost: the bus sends a stored message again, and the message that a reply or copy
 * is for is retried or delivered again.
 */
export class NatsSendTimedOut extends Error {
  readonly help =
    'It may have been stored all the same. The bus tries again later. Check that the NATS server can be reached, and in a cluster, that most of the servers that hold the stream are running.'

  /**
   * @param messageName the `$name` of the message
   * @param timeoutMs how long it was tried for
   */
  constructor(
    readonly messageName: string,
    readonly timeoutMs: Milliseconds
  ) {
    super(`NATS didn't confirm ${messageName} within ${timeoutMs} ms`)
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
