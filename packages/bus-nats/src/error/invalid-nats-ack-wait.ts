import { Milliseconds } from '@node-ts/bus-core'

/**
 * Thrown when `NatsTransport` is configured with an `ackWaitMs` that isn't a whole number of milliseconds above 0
 */
export class InvalidNatsAckWait extends Error {
  readonly help =
    'Set ackWaitMs in the NatsTransport configuration to a whole number of milliseconds, such as 30_000, or leave it out.'

  /**
   * @param ackWaitMs the value it was given
   */
  constructor(readonly ackWaitMs: Milliseconds) {
    super(
      `NatsTransport's ackWaitMs must be a whole number of milliseconds above 0, but was ${ackWaitMs}`
    )
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
