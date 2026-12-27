import {
  Milliseconds,
  ProvisionedResource,
  TransportProvisionOptions
} from '@node-ts/bus-core'
import { MAX_RETRY_DELAY, toRetryQueueDelay } from './retry-delay'

/**
 * The delay of every retry queue a message can wait in: each power of two from 1 ms up to the longest delay
 * RabbitMQ accepts
 */
const RETRY_QUEUE_DELAYS: Milliseconds[] = Array.from(
  { length: Math.log2(toRetryQueueDelay(MAX_RETRY_DELAY)) + 1 },
  (_, exponent) => 2 ** exponent
)

/**
 * Escapes a name for a RabbitMQ permission regular expression
 */
const escapeRegExp = (name: string): string =>
  name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * A RabbitMQ permission regular expression that matches exactly the given names, or nothing
 */
const matchExactly = (names: string[]): string =>
  names.length ? `^(${[...new Set(names)].map(escapeRegExp).join('|')})$` : '^$'

/**
 * An exchange or queue the transport declares
 */
export interface RabbitMqResource {
  kind: 'exchange' | 'queue'
  name: string
}

/**
 * A queue the transport declares, with the exact AMQP arguments it's declared with. RabbitMQ refuses to declare an
 * existing queue with different arguments, so the plan lists these as they are, for queues declared another way.
 */
export interface RabbitMqQueue {
  name: string
  durable: boolean
  arguments: { [argument: string]: string | number }
}

/**
 * Everything the transport declares for a bus
 */
export interface RabbitMqTopology {
  /**
   * A fanout exchange for each message the bus handles or sends, and each external topic it handles
   */
  messageExchanges: string[]
  /**
   * The message exchanges bound to the service queue, unless the transport only sends
   */
  handledExchanges: string[]
  /**
   * Whether the transport only sends, so it declares no queue
   */
  sendOnly: boolean
  /**
   * Whether the bus may send any message, such as a scheduler, so it needs to publish to any exchange
   */
  sendsAnyMessage: boolean
}

/**
 * What the transport declares on the broker: the names, the arguments, and how they're described in a plan. It makes no
 * requests, so a dry run can use it before the bus connects.
 */
export class RabbitMqTopologyDefinition {
  readonly retryQueue: string
  readonly retryQueueExchange: string
  readonly serviceQueueExchange: string

  /**
   * @param queueName the service queue
   * @param deadLetterQueueName the dead letter queue, which other services may share
   */
  constructor(
    readonly queueName: string,
    readonly deadLetterQueueName: string
  ) {
    this.retryQueue = `${queueName}-retry`
    this.retryQueueExchange = `${queueName}-retry`
    this.serviceQueueExchange = queueName
  }

  /**
   * Works out the exchanges and queues the bus needs
   */
  plan({
    handledMessageNames,
    topicIdentifiers,
    messageNames = [],
    sendOnly = false,
    sendsAnyMessage = false
  }: Pick<
    TransportProvisionOptions,
    'handledMessageNames' | 'topicIdentifiers'
  > &
    Partial<
      Pick<
        TransportProvisionOptions,
        'messageNames' | 'sendOnly' | 'sendsAnyMessage'
      >
    >): RabbitMqTopology {
    if (sendOnly) {
      return {
        messageExchanges: [...new Set(messageNames)],
        handledExchanges: [],
        sendOnly,
        sendsAnyMessage
      }
    }
    const handledExchanges = [
      ...new Set([...handledMessageNames, ...topicIdentifiers])
    ]
    return {
      messageExchanges: [...new Set([...messageNames, ...handledExchanges])],
      handledExchanges,
      sendOnly,
      sendsAnyMessage
    }
  }

  /**
   * The name of each retry queue a message can wait in
   */
  retryQueues(): string[] {
    return RETRY_QUEUE_DELAYS.map(delay => `${this.retryQueue}-${delay}ms`)
  }

  /**
   * A retry queue, which holds returned messages until their per-message TTL expires, then dead-letters them to the
   * service queue's exchange with an empty routing key, which routes them to the back of the service queue
   */
  retryQueueDefinition(name: string): RabbitMqQueue {
    return {
      name,
      durable: true,
      arguments: {
        'x-dead-letter-exchange': this.serviceQueueExchange,
        'x-dead-letter-routing-key': ''
      }
    }
  }

  /**
   * Every queue the transport declares for a bus that receives, with the arguments it's declared with
   */
  queueDefinitions(): RabbitMqQueue[] {
    return [
      {
        name: this.queueName,
        durable: true,
        arguments: {
          'x-dead-letter-exchange': this.retryQueueExchange,
          'x-dead-letter-routing-key': 'retry'
        }
      },
      /*
       Returned messages are delayed in a retry queue for each delay (see `retryQueueDefinition`). This one,
       with its 1 ms TTL, is what earlier versions nacked messages into. It's kept so messages already
       in it drain back to the service queue, and because the service queue's dead-letter arguments
       point at it: changing them would make declaring an existing service queue fail.
      */
      {
        name: this.retryQueue,
        durable: true,
        arguments: {
          'x-message-ttl': 1,
          'x-dead-letter-exchange': this.serviceQueueExchange,
          'x-dead-letter-routing-key': ''
        }
      },
      { name: this.deadLetterQueueName, durable: true, arguments: {} },
      ...this.retryQueues().map(name => this.retryQueueDefinition(name))
    ]
  }

  /**
   * The exchanges and queues `initialize()` checks exist: those the bus receives through. The exchanges of messages
   * it only sends are checked the first time it sends to each.
   */
  listResources(topology: RabbitMqTopology): RabbitMqResource[] {
    if (topology.sendOnly) {
      return []
    }
    const exchanges = [
      this.retryQueueExchange,
      this.serviceQueueExchange,
      ...topology.handledExchanges
    ]
    return [
      ...exchanges.map(name => ({ kind: 'exchange' as const, name })),
      ...this.queueDefinitions().map(({ name }) => ({
        kind: 'queue' as const,
        name
      }))
    ]
  }

  /**
   * Describes the exchanges, queues and bindings of the topology for a provisioning plan, with every setting they
   * need, so they can be declared from it by other tooling
   */
  describe(topology: RabbitMqTopology): ProvisionedResource[] {
    const exchanges: ProvisionedResource[] = topology.messageExchanges.map(
      name => ({
        type: 'rabbitmq-exchange',
        name,
        properties: { type: 'fanout', durable: true }
      })
    )
    if (topology.sendOnly) {
      return exchanges
    }
    const queueName = this.queueName
    const binding = (
      queue: string,
      exchange: string,
      routingKey: string
    ): ProvisionedResource => ({
      type: 'rabbitmq-binding',
      name: `${exchange} -> ${queue}`,
      properties: { exchange, queue, routingKey }
    })
    return [
      ...[this.retryQueueExchange, this.serviceQueueExchange].map(name => ({
        type: 'rabbitmq-exchange',
        name,
        properties: { type: 'direct', durable: true }
      })),
      ...exchanges,
      ...this.queueDefinitions().map(
        ({
          name,
          durable,
          arguments: queueArguments
        }): ProvisionedResource => ({
          type: 'rabbitmq-queue',
          name,
          properties: { durable, arguments: { ...queueArguments } }
        })
      ),
      binding(this.retryQueue, this.retryQueueExchange, 'retry'),
      binding(this.deadLetterQueueName, this.retryQueueExchange, 'error'),
      binding(queueName, this.serviceQueueExchange, ''),
      ...topology.handledExchanges.map(exchange =>
        binding(queueName, exchange, '')
      )
    ]
  }

  /**
   * The vhost permissions the transport needs at runtime once the topology is declared. It declares nothing, so it
   * needs no `configure` permission. It publishes to the exchange of each message, or any exchange when it may send
   * any message, and to the default exchange (for retries, dead letters and replies), and consumes the service
   * queue. From RabbitMQ 4.3.1, the passive declares that check exchanges and queues exist need some permission on
   * each, so `read` also covers the dead letter and retry queues, and the service and legacy retry exchanges, which
   * share the queues' names.
   */
  runtimePermissions(topology: RabbitMqTopology): {
    configure: string
    write: string
    read: string
  } {
    return {
      configure: '^$',
      write: topology.sendsAnyMessage
        ? '.*'
        : matchExactly(['amq.default', ...topology.messageExchanges]),
      read: topology.sendOnly
        ? '^$'
        : `^(${[this.queueName, this.retryQueue, this.deadLetterQueueName]
            .map(escapeRegExp)
            .join('|')}|${escapeRegExp(this.retryQueue)}-\\d+ms)$`
    }
  }
}
