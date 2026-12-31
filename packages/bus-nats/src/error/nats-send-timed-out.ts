import { Milliseconds } from '@node-ts/bus-core'

/**
 * Thrown when NATS didn't confirm a stored message in time. It's still stored, and the bus sends it again later.
 */
export class NatsSendTimedOut extends Error {
  readonly help =
    'The message is still stored, and the bus sends it again. Check that the NATS server can be reached, and in a cluster, that most of the servers that hold the stream are running.'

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
