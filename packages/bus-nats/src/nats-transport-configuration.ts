import { NodeConnectionOptions } from '@nats-io/transport-node'
import { Milliseconds, TransportConfiguration } from '@node-ts/bus-core'

/**
 * How `NatsTransport` connects, and the queue it receives from. There's no `deadLetterQueueName`: each queue has its own
 * subject in the dead letter stream.
 */
export interface NatsTransportConfiguration extends Omit<
  TransportConfiguration,
  'deadLetterQueueName'
> {
  /**
   * The name of the service's queue, which every instance of the service shares. It names the service's consumers and its
   * queue stream. Characters that NATS reserves, such as `.`, are encoded.
   * @example order-booking-service
   */
  queueName: string

  /**
   * How to connect to NATS: the options of `connect()` from `@nats-io/transport-node`, such as `servers`, `tls`, `user` and
   * `pass`, `token` or `authenticator`. By default it connects to `127.0.0.1:4222`.
   * @default {}
   * @example { servers: process.env.NATS_URL }
   */
  connection?: NodeConnectionOptions | undefined

  /**
   * What the name of every stream and subject starts with. Services that send each other messages need the same one. Give
   * each environment that shares a NATS account a different one, to keep them apart.
   * @default bus
   */
  prefix?: string | undefined

  /**
   * How long a message is left with its receiver before it's delivered again, in milliseconds. The bus renews it while the
   * message is handled, so this is how long a message waits after its process stopped. `provision()` sets it on the
   * service's consumers.
   * @default 30_000
   */
  ackWaitMs?: Milliseconds | undefined

  /**
   * How many servers of a cluster keep a copy of each stream that `provision()` creates: 1, 3 or 5. It doesn't change
   * streams that exist.
   * @default 3, or 1 if the server isn't in a cluster
   */
  replicas?: number | undefined
}
