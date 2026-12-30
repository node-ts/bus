import { TransportConfiguration } from '@node-ts/bus-core'
import { RabbitMqConnectionRecoveryConfiguration } from './rabbitmq-connection-recovery-configuration'

/**
 * The type of a RabbitMQ queue. RabbitMQ replicates `quorum` queues across a cluster, and counts how often each of their
 * messages was delivered.
 */
export type RabbitMqQueueType = 'quorum' | 'classic'

export interface RabbitMqTransportConfiguration extends TransportConfiguration {
  /**
   * The amqp connection string to use to connect to the rabbit mq instance
   * @example amqp://guest:guest@localhost
   */
  connectionString: string

  /**
   * The URL of RabbitMQ's management API, for what AMQP can't tell. Only two commands use it:
   *
   * - `bus prune` (`bus.prune()`) lists the bindings of the service queue
   * - `bus failed --source dead-letters` (`bus.listDeadLetters()`) reads the delivery limit of the dead letter queue. Before
   *   RabbitMQ 4.3 it needs that, since every look at a dead letter counts as a delivery. From 4.3 it's optional.
   *
   * Its user and vhost come from `connectionString`, unless the URL has a user of its own. The user needs the management tag
   * and access to the vhost. It must be the management API of the same broker as `connectionString`.
   * @example http://rabbitmq:15672
   */
  managementUrl?: string | undefined

  /**
   * The type of the queues the transport declares. RabbitMQ can't change the type of a queue, so set it to `classic` to
   * keep the queue of a service that ran on 1.x. Retries that fall due while the broker crashes can be lost with
   * `classic`.
   * @default 'quorum'
   */
  queueType?: RabbitMqQueueType | undefined

  /**
   * Whether messages are sent as persistent, so they survive a broker restart. Set it to `false` for messages that
   * are cheap to lose, since the broker doesn't have to write those to disk.
   * @default true
   */
  persistentMessages?: boolean | undefined

  /**
   * How to reconnect when the connection or channel to RabbitMQ is lost. After reconnecting, the
   * transport re-declares its exchanges, queues and bindings and resumes consuming. The initial
   * connection in `connect()` isn't retried and fails straight away if the broker can't be reached.
   * @default { enabled: true, initialDelay: 100, maxDelay: 30000, factor: 2, jitter: 0.2, maxRetries: Infinity }
   */
  connectionRecovery?: RabbitMqConnectionRecoveryConfiguration | undefined
}
