import { Logger, ResourcesNotProvisioned } from '@node-ts/bus-core'
import { Channel } from 'amqplib'
import {
  isAccessRefused,
  isChannelLost,
  isDeclaredOtherwise,
  isNotFound
} from './broker-error'
import { RabbitMqQueueMismatch, RabbitMqResourceCheckRefused } from './error'
import { abandonChannel, RabbitMqConnection } from './rabbitmq-connection'
import {
  RabbitMqQueue,
  RabbitMqResource,
  RabbitMqTopology,
  RabbitMqTopologyDefinition
} from './rabbitmq-topology'
import { RabbitMqQueueType } from './rabbitmq-transport-configuration'

const keyOf = ({ kind, name }: RabbitMqResource): string => `${kind}:${name}`

/**
 * Keeps the exchanges, queues and bindings that the transport needs on the broker.
 *
 * If the bus provisioned at startup (`withAutoProvision()`), it declares each on first use, and all of them again before
 * the transport sends or consumes on a new channel. Otherwise it declares nothing, and only checks that what's used
 * exists. Either way it remembers what it found, so that each is only declared or checked once.
 */
export class RabbitMqTopologyKeeper {
  /**
   * What to declare again. It's undefined unless the bus provisioned at startup, and then nothing is declared at runtime.
   */
  private provisioned: RabbitMqTopology | undefined
  /**
   * The exchanges and queues that were found or declared, so that each is only checked or declared once
   */
  private readonly known = new Set<string>()
  /**
   * The check or declare in progress for each exchange, which every send that needs it shares
   */
  private readonly exchangeChecks = new Map<string, Promise<void>>()
  /**
   * Whether to check exchanges and queues exist, at startup and before they're first used. Off with
   * `withResourceVerification(false)`, so the transport needs no permission to check them.
   */
  private verifyResources = true

  /**
   * @param definition the names and arguments of what to declare
   * @param connection the connection to declare and check on
   * @param logger the transport's logger
   */
  constructor(
    private readonly definition: RabbitMqTopologyDefinition,
    private readonly connection: RabbitMqConnection,
    private readonly logger: Logger
  ) {}

  /**
   * Whether it declares things at runtime, because the bus provisioned at startup
   */
  get declaresAtRuntime(): boolean {
    return !!this.provisioned
  }

  /**
   * Sets what to do at runtime
   * @param autoProvision whether to declare what `provision` did. A bus can also provision before it's initialized without
   * wanting that.
   * @param verifyResources whether to check that what it doesn't declare exists
   */
  initialize(autoProvision: boolean, verifyResources: boolean): void {
    if (!autoProvision) {
      this.provisioned = undefined
      this.known.clear()
    }
    this.verifyResources = verifyResources
  }

  /**
   * Declares the topology, and from then on declares it again whenever the broker may have lost it
   * @param topology what to declare
   * @throws RabbitMqQueueMismatch if the service queue exists with another type or other settings, before anything else
   * is declared
   */
  async provision(topology: RabbitMqTopology): Promise<void> {
    const channel = await this.connection.openCheckChannel()
    try {
      if (!topology.sendOnly) {
        await this.declareServiceQueue(channel)
      }
      await this.declareTopology(channel, topology)
    } finally {
      abandonChannel(channel)
    }
    this.provisioned = topology
  }

  /**
   * Whether the service queue is bound to an exchange, so that its messages would be lost without the topology. It's only
   * known when the bus provisioned at startup.
   */
  isHandled(exchange: string): boolean {
    return !!this.provisioned?.handledExchanges.includes(exchange)
  }

  /**
   * Declares the topology again when the bus provisioned at startup, in case the broker lost any of it
   * @param channel the channel to declare it on
   * @throws the broker's error if it's refused
   */
  async declareAgain(channel: Channel): Promise<void> {
    if (this.provisioned) {
      await this.declareTopology(channel, this.provisioned)
    }
  }

  /**
   * Checks exchanges and queues exist with passive declares, on channels of their own: the broker closes a channel
   * when what it checks for doesn't exist, so another is opened after each one that's missing
   * @returns those that don't exist, with what the broker said
   * @throws RabbitMqResourceCheckRefused if the user has no permission to check one, which RabbitMQ 4.3.1 and later
   * require
   */
  async findMissingResources(
    resources: RabbitMqResource[]
  ): Promise<(RabbitMqResource & { error: unknown })[]> {
    const missing: (RabbitMqResource & { error: unknown })[] = []
    let channel = await this.connection.openCheckChannel()
    try {
      for (const resource of resources) {
        try {
          if (resource.kind === 'queue') {
            await channel.checkQueue(resource.name)
          } else {
            await channel.checkExchange(resource.name)
          }
        } catch (error) {
          if (isAccessRefused(error)) {
            throw new RabbitMqResourceCheckRefused(
              resource.kind,
              resource.name,
              error
            )
          }
          if (!isNotFound(error)) {
            throw error
          }
          missing.push({ ...resource, error })
          channel = await this.connection.openCheckChannel()
        }
      }
    } finally {
      abandonChannel(channel)
    }
    return missing
  }

  /**
   * Declares the exchange of a message the first time it's published to, when the bus provisioned at startup, or
   * otherwise checks once that it exists, since the broker closes the channel of a publish to an exchange that
   * doesn't. Sends to the same exchange share one check, since a connection has a limited number of channels.
   * @param messageName the `$name` of the message, for the error
   * @returns undefined when there's nothing to wait for
   * @throws ResourcesNotProvisioned if the bus didn't provision at startup and the exchange doesn't exist
   */
  ensureExchange(
    exchange: string,
    messageName: string
  ): Promise<void> | undefined {
    if (this.isKnown({ kind: 'exchange', name: exchange })) {
      return undefined
    }
    let check = this.exchangeChecks.get(exchange)
    if (!check) {
      check = this.checkExchange(exchange, messageName).finally(() =>
        this.exchangeChecks.delete(exchange)
      )
      this.exchangeChecks.set(exchange, check)
    }
    return check
  }

  /**
   * Has an exchange or queue checked or declared again before it's next used
   */
  forget(resource: RabbitMqResource): void {
    this.known.delete(keyOf(resource))
  }

  /**
   * Declares a retry queue the first time it's used, when the bus provisioned at startup, or otherwise checks once
   * that it exists, since the broker silently drops a message sent to a queue that doesn't
   * @throws ResourcesNotProvisioned if the bus didn't provision at startup and the queue doesn't exist
   */
  async ensureRetryQueue(retryQueue: string): Promise<void> {
    const resource: RabbitMqResource = { kind: 'queue', name: retryQueue }
    if (!this.isKnown(resource)) {
      await this.ensure(resource, async channel =>
        this.assertRetryQueue(channel, retryQueue)
      )
    }
  }

  /**
   * Declares the dead letter queue without the rest of the topology
   */
  async declareDeadLetterQueue(): Promise<void> {
    await this.declareOrCheck(
      { kind: 'queue', name: this.definition.deadLetterQueueName },
      async channel => this.createDeadLetterQueue(channel)
    )
  }

  /**
   * Declares or checks an exchange on a channel of its own, and tries again if the channel is lost before the broker
   * answers
   */
  private async checkExchange(
    exchange: string,
    messageName: string
  ): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.ensure(
          { kind: 'exchange', name: exchange },
          async channel => this.assertExchange(channel, exchange),
          messageName
        )
        return
      } catch (error) {
        if (this.connection.failure) {
          throw this.connection.failure
        }
        if (this.connection.isClosing || !isChannelLost(error)) {
          throw error
        }
        this.logger.debug('Channel was lost while checking an exchange', {
          exchange,
          attempt
        })
      }
      await this.connection.waitBeforeRecovering(attempt)
    }
  }

  /**
   * Whether an exchange or queue needn't be checked or declared, as when nothing is, with `verifyResources` off
   */
  private isKnown(resource: RabbitMqResource): boolean {
    return (
      this.known.has(keyOf(resource)) ||
      (!this.provisioned && !this.verifyResources)
    )
  }

  /**
   * Declares an exchange or queue when the bus provisioned at startup, or otherwise checks that it exists
   * @param messageName the `$name` of the message that's sent to it, if it's an exchange
   * @throws ResourcesNotProvisioned if it doesn't
   * @throws RabbitMqResourceCheckRefused if the user has no permission to check it
   */
  private async ensure(
    resource: RabbitMqResource,
    declare: (channel: Channel) => Promise<void>,
    messageName?: string
  ): Promise<void> {
    if (this.provisioned) {
      await this.declareOrCheck(resource, declare)
    } else {
      const [missing] = await this.findMissingResources([resource])
      if (missing) {
        throw new ResourcesNotProvisioned(
          'RabbitMqTransport',
          [`RabbitMQ ${missing.kind} ${missing.name}`],
          messageName
        )
      }
    }
    this.known.add(keyOf(resource))
  }

  /**
   * Declares an exchange or queue on a channel of its own, since the broker closes the channel of a refused one. If the
   * user may no longer declare it, it's enough that it exists.
   * @throws the broker's error if it's refused
   */
  private async declareOrCheck(
    resource: RabbitMqResource,
    declare: (channel: Channel) => Promise<void>
  ): Promise<void> {
    const channel = await this.connection.openCheckChannel()
    try {
      await declare(channel)
    } catch (error) {
      if (
        !isAccessRefused(error) ||
        (await this.findMissingResources([resource])).length
      ) {
        throw error
      }
    } finally {
      abandonChannel(channel)
    }
  }

  /**
   * Declares the service queue. RabbitMQ only says which setting of an existing one differs first, so when it refuses, the
   * queue is declared as the other type to find out whether it's one of those.
   * @throws RabbitMqQueueMismatch if it exists with another type or other settings
   * @throws the error of either declare, if it's lost or refused for another reason
   */
  private async declareServiceQueue(channel: Channel): Promise<void> {
    const { queueName, deadLetterQueueName, queueType } = this.definition
    try {
      await this.assertQueue(channel, this.definition.serviceQueueDefinition())
    } catch (error) {
      if (!isDeclaredOtherwise(error)) {
        throw error
      }
      const otherType = queueType === 'quorum' ? 'classic' : 'quorum'
      const other = new RabbitMqTopologyDefinition(
        queueName,
        deadLetterQueueName,
        otherType
      )
      const otherChannel = await this.connection.openCheckChannel()
      let existingType: RabbitMqQueueType | undefined
      try {
        await this.assertQueue(otherChannel, other.serviceQueueDefinition())
        existingType = otherType
      } catch (otherError) {
        // Any other error, such as a lost connection, doesn't say what the queue is
        if (!isDeclaredOtherwise(otherError)) {
          throw otherError
        }
      } finally {
        abandonChannel(otherChannel)
      }
      throw new RabbitMqQueueMismatch(queueName, queueType, existingType)
    }
  }

  /**
   * Declares the dead letter queue if there's none. Services can share it, so it may exist with another type, and RabbitMQ
   * would refuse to declare that.
   */
  private async createDeadLetterQueue(channel: Channel): Promise<void> {
    const queue = this.definition.deadLetterQueueDefinition()
    const [missing] = await this.findMissingResources([
      { kind: 'queue', name: queue.name }
    ])
    if (missing) {
      await this.assertQueue(channel, queue)
    }
  }

  /**
   * Declares the exchanges, queues and bindings of the topology
   */
  private async declareTopology(
    channel: Channel,
    topology: RabbitMqTopology
  ): Promise<void> {
    this.known.clear()
    if (!topology.sendOnly) {
      await this.createExchanges(channel)
      await this.createQueues(channel)
      await this.bindQueues(channel)
      for (const retryQueue of this.definition.retryQueues()) {
        await this.assertRetryQueue(channel, retryQueue)
      }
    }
    await Promise.all(
      topology.messageExchanges.map(async exchange =>
        this.assertExchange(channel, exchange)
      )
    )
    await Promise.all(
      topology.handledExchanges.map(async exchangeName => {
        this.logger.debug('Binding exchange to queue.', {
          exchangeName,
          queueName: this.definition.queueName
        })
        await channel.bindQueue(this.definition.queueName, exchangeName, '')
      })
    )
  }

  private async createExchanges(channel: Channel): Promise<void> {
    for (const exchange of this.definition.serviceExchanges()) {
      await channel.assertExchange(exchange, 'direct', { durable: true })
    }
  }

  private async bindQueues(channel: Channel): Promise<void> {
    for (const {
      queue,
      exchange,
      routingKey
    } of this.definition.serviceBindings()) {
      await channel.bindQueue(queue, exchange, routingKey)
    }
  }

  private async createQueues(channel: Channel): Promise<void> {
    await this.assertQueue(channel, this.definition.serviceQueueDefinition())
    const legacyRetryQueue = this.definition.legacyRetryQueueDefinition()
    if (legacyRetryQueue) {
      await this.assertQueue(channel, legacyRetryQueue)
    }
    await this.createDeadLetterQueue(channel)
  }

  private async assertExchange(
    channel: Channel,
    topicIdentifier: string
  ): Promise<void> {
    this.logger.debug('Asserting exchange', { messageName: topicIdentifier })
    await channel.assertExchange(topicIdentifier, 'fanout', { durable: true })
    this.known.add(keyOf({ kind: 'exchange', name: topicIdentifier }))
  }

  /**
   * Declares a queue with exactly the durability and arguments of its definition
   */
  private async assertQueue(
    channel: Channel,
    { name, durable, arguments: queueArguments }: RabbitMqQueue
  ): Promise<void> {
    await channel.assertQueue(name, {
      durable,
      arguments: { ...queueArguments }
    })
  }

  /**
   * Declares a retry queue that dead-letters expired messages back to the service queue
   */
  private async assertRetryQueue(
    channel: Channel,
    retryQueue: string
  ): Promise<void> {
    this.logger.debug('Asserting retry queue', { retryQueue })
    await this.assertQueue(
      channel,
      this.definition.retryQueueDefinition(retryQueue)
    )
    this.known.add(keyOf({ kind: 'queue', name: retryQueue }))
  }
}
