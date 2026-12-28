import {
  ProvisionedResource,
  TransportProvisionOptions
} from '@node-ts/bus-core'
import { RabbitMqQueueType } from './rabbitmq-transport-configuration'
import { RETRY_QUEUE_DELAYS } from './retry-delay'

/**
 * How often RabbitMQ delivers a message of a quorum queue before it dead-letters it. The bus has a lower limit of its own,
 * which says why in the dead letter, so this is only for messages that never reach the bus. It has to be a number:
 * unset, RabbitMQ 4 stops after 20, and without a limit (`-1`), 3.13 drops a message the first time it's delivered again.
 */
const DELIVERY_LIMIT = 1_000

/**
 * How often RabbitMQ delivers a message of the dead letter queue. Looking at one counts, and there's nowhere to
 * dead-letter it to, so RabbitMQ 4 would delete it at its default limit of 20.
 */
const DEAD_LETTER_DELIVERY_LIMIT = 1_000_000

/**
 * Has a quorum queue keep a message that it dead-letters until the queue that gets it has confirmed it. RabbitMQ requires
 * the overflow setting for that. Otherwise the message is lost if the broker crashes in between.
 */
const AT_LEAST_ONCE = {
  'x-dead-letter-strategy': 'at-least-once',
  'x-overflow': 'reject-publish'
}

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
 * A binding of a queue the transport declares to an exchange
 */
export interface RabbitMqBinding {
  queue: string
  exchange: string
  routingKey: string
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
   * @param queueType the type of every queue. It's always declared, since the default type of a virtual host can be either.
   */
  constructor(
    readonly queueName: string,
    readonly deadLetterQueueName: string,
    readonly queueType: RabbitMqQueueType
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
        'x-queue-type': this.queueType,
        'x-dead-letter-exchange': this.serviceQueueExchange,
        'x-dead-letter-routing-key': '',
        ...(this.isQuorum && AT_LEAST_ONCE)
      }
    }
  }

  /**
   * The queue the service receives from. RabbitMQ only dead-letters from it if it gives up on delivering a message.
   */
  serviceQueueDefinition(): RabbitMqQueue {
    return {
      name: this.queueName,
      durable: true,
      arguments: {
        'x-queue-type': this.queueType,
        ...(this.isQuorum
          ? {
              'x-delivery-limit': DELIVERY_LIMIT,
              'x-dead-letter-exchange': '',
              'x-dead-letter-routing-key': this.deadLetterQueueName,
              ...AT_LEAST_ONCE
            }
          : {
              'x-dead-letter-exchange': this.retryQueueExchange,
              'x-dead-letter-routing-key': 'retry'
            })
      }
    }
  }

  /**
   * The dead letter queue. Other services may have declared it with another type, which works as well.
   */
  deadLetterQueueDefinition(): RabbitMqQueue {
    return {
      name: this.deadLetterQueueName,
      durable: true,
      arguments: {
        'x-queue-type': this.queueType,
        ...(this.isQuorum && { 'x-delivery-limit': DEAD_LETTER_DELIVERY_LIMIT })
      }
    }
  }

  /**
   * The queue that earlier versions nacked messages into. With classic queues it's kept so messages already in it drain
   * back to the service queue, and because the service queue's dead-letter arguments point at it: changing them would make
   * declaring an existing service queue fail.
   */
  legacyRetryQueueDefinition(): RabbitMqQueue | undefined {
    return this.isQuorum
      ? undefined
      : {
          name: this.retryQueue,
          durable: true,
          arguments: {
            'x-queue-type': this.queueType,
            'x-message-ttl': 1,
            'x-dead-letter-exchange': this.serviceQueueExchange,
            'x-dead-letter-routing-key': ''
          }
        }
  }

  private get isQuorum(): boolean {
    return this.queueType === 'quorum'
  }

  /**
   * The direct exchanges that route messages back to the service queue
   */
  serviceExchanges(): string[] {
    return this.isQuorum
      ? [this.serviceQueueExchange]
      : [this.retryQueueExchange, this.serviceQueueExchange]
  }

  /**
   * The bindings to the exchanges of `serviceExchanges`
   */
  serviceBindings(): RabbitMqBinding[] {
    return [
      ...(this.isQuorum
        ? []
        : [
            {
              queue: this.retryQueue,
              exchange: this.retryQueueExchange,
              routingKey: 'retry'
            },
            {
              queue: this.deadLetterQueueName,
              exchange: this.retryQueueExchange,
              routingKey: 'error'
            }
          ]),
      {
        queue: this.queueName,
        exchange: this.serviceQueueExchange,
        routingKey: ''
      }
    ]
  }

  /**
   * Every queue the transport declares for a bus that receives, with the arguments it's declared with
   */
  queueDefinitions(): RabbitMqQueue[] {
    const legacyRetryQueue = this.legacyRetryQueueDefinition()
    return [
      this.serviceQueueDefinition(),
      ...(legacyRetryQueue ? [legacyRetryQueue] : []),
      this.deadLetterQueueDefinition(),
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
    const exchanges = [...this.serviceExchanges(), ...topology.handledExchanges]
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
    const bindings = [
      ...this.serviceBindings(),
      ...topology.handledExchanges.map(exchange => ({
        queue: queueName,
        exchange,
        routingKey: ''
      }))
    ]
    return [
      ...this.serviceExchanges().map(name => ({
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
      ...bindings.map(({ exchange, queue, routingKey }) => ({
        type: 'rabbitmq-binding',
        name: `${exchange} -> ${queue}`,
        properties: { exchange, queue, routingKey }
      }))
    ]
  }

  /**
   * The vhost permissions the transport needs at runtime once the topology is declared. It declares nothing, so it
   * needs no `configure` permission. It publishes to the exchange of each message, or any exchange when it may send
   * any message, and to the default exchange (for retries, dead letters and replies), and consumes the service
   * queue. From RabbitMQ 4.3.1, the passive declares that check exchanges and queues exist need some permission on
   * each, so `read` also covers the dead letter and retry queues, and the service exchanges, which share the queues' names.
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
        : `^(${[...this.serviceExchanges(), this.deadLetterQueueName]
            .map(escapeRegExp)
            .join('|')}|${escapeRegExp(this.retryQueue)}-\\d+ms)$`
    }
  }
}
