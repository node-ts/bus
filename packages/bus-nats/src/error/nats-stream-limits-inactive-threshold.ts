import { Milliseconds } from '@node-ts/bus-core'

/**
 * Thrown by `provision()` and `initialize()` when a stream that the service receives from has a
 * `consumer_limits.inactive_threshold`. NATS gives that to every consumer of the stream, so it would delete the service's
 * consumer, and the messages it has yet to receive, once the service had been down for that long.
 */
export class NatsStreamLimitsInactiveThreshold extends Error {
  readonly help: string

  /**
   * @param stream the stream with the limit
   * @param inactiveThresholdMs the limit, in milliseconds
   */
  constructor(
    readonly stream: string,
    readonly inactiveThresholdMs: Milliseconds
  ) {
    super(
      `NatsTransport can't use the NATS stream ${stream}: it has a consumer_limits.inactive_threshold of ${inactiveThresholdMs} ms, so NATS would delete the service's consumer, with its unread messages, once the service had been down that long`
    )
    this.help = `Remove the limit from the stream, or ask whoever manages it to. \`nats stream info ${stream}\` shows it.`
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
