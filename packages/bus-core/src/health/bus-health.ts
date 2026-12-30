import type { BusState } from '../service-bus/bus-state'
import type { Milliseconds } from '../util/milliseconds'
import { ConnectionHealth } from './connection-health'

/**
 * What `bus.health()` returns: one answer for each thing that asks. It can be shown to anyone: it holds no host, user,
 * queue, endpoint or message name, and no text of an error.
 */
export interface BusHealth {
  /**
   * Whether the process is worth keeping, for a liveness probe. It's only false once the transport has given up on its
   * connection for good (`failed`), which a restart fixes. An outage of the broker or database doesn't change it.
   */
  readonly live: boolean

  /**
   * Whether a rollout may go on and this instance may get traffic, for a readiness probe. It becomes true once the bus is
   * started and has been seen receiving, and stays true until it's stopped or disposed, a signal arrives, or the transport
   * gives up. So it stays true in an outage.
   *
   * A bus that isn't started, because it only sends or has a `Receiver`, is ready from `initialize()` to `dispose()`.
   */
  readonly ready: boolean

  /**
   * Whether the bus works now, for alerts. It's `unhealthy` once any part has been down for 5 seconds, and while the bus
   * isn't ready.
   */
  readonly status: 'healthy' | 'unhealthy'

  /**
   * The same as `bus.state`
   */
  readonly state: BusState

  /**
   * The connection to the broker, and whether messages can be read from it
   */
  readonly transport: ConnectionHealth

  /**
   * The connection to the database
   */
  readonly persistence: ConnectionHealth

  /**
   * Whether stored messages, such as delayed ones, are being sent. It's only there on a bus that sends them.
   */
  readonly dispatcher?: ConnectionHealth | undefined

  /**
   * What the bus is handling. It never makes the bus unhealthy, since a slow handler can't be told from a stuck one.
   * Compare `longestMs` with what your own handlers take.
   */
  readonly handling: {
    /**
     * How many messages are being handled
     */
    readonly messages: number
    /**
     * How many can be at once, from `withConcurrency()`
     */
    readonly concurrency: number
    /**
     * How long the one that's been handled for the longest has taken, or 0 if there's none
     */
    readonly longestMs: Milliseconds
  }
}
