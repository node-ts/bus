import { Milliseconds } from '@node-ts/bus-core'
import { RabbitMqTransportConfiguration } from './rabbitmq-transport-configuration'

/**
 * How long the transport waits. Every transport uses the defaults; tests shorten them.
 */
export interface RabbitMqLimits {
  /**
   * The longest `stop()` waits for the broker to confirm it cancelled the consumer, a stored message waits for its
   * confirm after that, and `dispose()` waits for a broker that's reading. A broker that's low on memory or disk
   * stops reading from connections that publish, so it may not answer until that's cleared.
   */
  stopTimeoutMs: Milliseconds
  /**
   * How long a message that can't be dead-lettered waits before the next try
   */
  deadLetterRetryDelayMs: Milliseconds
  /**
   * How long to wait before putting a message back on the service queue, when no other queue took it
   */
  copyRefusedPauseMs: Milliseconds
  /**
   * How often to see whether the consumer is idle. After three times in a row, it's checked that the broker still delivers
   */
  deliveryCheckMs: Milliseconds
  /**
   * How long replaying a dead letter waits for the broker to confirm the copy. All the others are held meanwhile.
   */
  replayTimeoutMs: Milliseconds
  /**
   * How long provisioning can take to bind a queue that it has declared, which needs a few round trips to the broker. A
   * dead letter that waits isn't delayed for it, since `deadLetterRetryDelayMs` is longer.
   */
  bindingTimeMs: Milliseconds
}

const DEFAULT_LIMITS: Readonly<RabbitMqLimits> = Object.freeze({
  stopTimeoutMs: 5_000,
  deadLetterRetryDelayMs: 30_000,
  copyRefusedPauseMs: 5_000,
  deliveryCheckMs: 10_000,
  replayTimeoutMs: 30_000,
  bindingTimeMs: 10_000
})

const LIMITS = Symbol('RabbitMqLimits')

type LimitedConfiguration = RabbitMqTransportConfiguration & {
  [LIMITS]?: Partial<RabbitMqLimits>
}

/**
 * Shortens the limits of a transport, for tests. They're kept under a symbol, so that they show in neither the options
 * nor the types that users of the package see.
 * @param configuration the configuration to give the transport
 * @param limits those to shorten
 */
export const withLimits = (
  configuration: RabbitMqTransportConfiguration,
  limits: Partial<RabbitMqLimits>
): RabbitMqTransportConfiguration => {
  const limited: LimitedConfiguration = { ...configuration, [LIMITS]: limits }
  return limited
}

/**
 * The limits of a transport with this configuration
 */
export const limitsOf = (
  configuration: LimitedConfiguration
): RabbitMqLimits => ({ ...DEFAULT_LIMITS, ...configuration[LIMITS] })
