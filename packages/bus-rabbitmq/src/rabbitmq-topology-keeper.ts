import {
  Logger,
  ResourcesNotProvisioned,
  serializeError
} from '@node-ts/bus-core'
import { Channel } from 'amqplib'
import {
  isAccessRefused,
  isChannelLost,
  isNotFound,
  isQueueUnavailable,
  isRefused,
  isTemporaryRefusal
} from './broker-error'
import { RabbitMqResourceCheckRefused } from './error'
import { abandonChannel, RabbitMqConnection } from './rabbitmq-connection'
import { TopologyRefusal } from './rabbitmq-publisher'
import {
  RabbitMqQueue,
  RabbitMqResource,
  RabbitMqTopology,
  RabbitMqTopologyDefinition
} from './rabbitmq-topology'
import { RepeatedErrorLog } from './repeated-error-log'

/**
 * What the topology keeper tells and asks the rest of the transport
 */
export interface RabbitMqTopologyWatcher {
  /**
   * Called when `refusal` changes in a way that messages waiting for the topology may now be sent or rejected
   */
  topologyChanged(): void
  /**
   * How many messages wait for the topology, for logs
   */
  heldCount(): number
  /**
   * Whether the consumer is being restored, which declares the topology again too
   */
  isRestoringConsumer(): boolean
}

/**
 * Keeps the exchanges, queues and bindings that the transport needs on the broker.
 *
 * If the bus provisioned at startup (`withAutoProvision()`), it declares each on first use, and all of them again before
 * the transport sends or consumes on a new channel. Otherwise it declares nothing, and only checks that what's used
 * exists. Either way it remembers what it found, so that each is only declared or checked once.
 *
 * While what it declares may be missing, `refusal` is set, and it goes on declaring it until the broker accepts it.
 */
export class RabbitMqTopologyKeeper {
  /**
   * What to declare again. It's undefined unless the bus provisioned at startup, and then nothing is declared at runtime.
   */
  private provisioned: RabbitMqTopology | undefined
  private currentRefusal: TopologyRefusal | undefined
  private isRecovering = false
  private assertedExchanges: { [key: string]: boolean } = {}
  private assertedRetryQueues = new Set<string>()
  /**
   * The exchanges and queues found to exist when the bus didn't provision at startup, so each is only checked once
   */
  private readonly checkedResources = new Set<string>()
  /**
   * The check or declare in progress for each exchange, which every send that needs it shares
   */
  private readonly exchangeChecks = new Map<string, Promise<void>>()
  /**
   * Whether to check exchanges and queues exist, at startup and before they're first used. Off with
   * `withResourceVerification(false)`, so the transport needs no permission to check them.
   */
  private verifyResources = true
  private readonly refusalLog: RepeatedErrorLog

  /**
   * @param definition the names and arguments of what to declare
   * @param connection the connection to declare and check on
   * @param watcher the rest of the transport
   * @param logger the transport's logger
   */
  constructor(
    private readonly definition: RabbitMqTopologyDefinition,
    private readonly connection: RabbitMqConnection,
    private readonly watcher: RabbitMqTopologyWatcher,
    private readonly logger: Logger
  ) {
    this.refusalLog = new RepeatedErrorLog(logger)
  }

  /**
   * Set while the topology's queues or bindings may be missing, so messages that need them mustn't be sent: from when the
   * broker cancels the consumer or refuses to declare the topology again, until it accepts it. When the bus didn't
   * provision at startup, until the service queue exists.
   */
  get refusal(): TopologyRefusal | undefined {
    return this.currentRefusal
  }

  /**
   * Whether it declares things at runtime, because the bus provisioned at startup
   */
  get declaresAtRuntime(): boolean {
    return !!this.provisioned
  }

  /**
   * Forgets a refusal by the broker of an earlier connection
   */
  clearRefusal(): void {
    this.currentRefusal = undefined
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
    }
    this.verifyResources = verifyResources
  }

  /**
   * Declares the topology, and from then on declares it again whenever the broker may have lost it
   * @param channel the channel to declare it on
   * @param topology what to declare
   */
  async provision(channel: Channel, topology: RabbitMqTopology): Promise<void> {
    await this.declareTopology(channel, topology)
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
   * Called when the broker cancels the consumer, so the queue was probably deleted. Until it's back, RabbitMQ would
   * confirm messages for it, and retries that come back through it, and drop them.
   */
  queueMayBeMissing(): void {
    if (this.currentRefusal) {
      return
    }
    this.currentRefusal = {
      queueName: this.definition.queueName,
      isTemporary: true
    }
    void this.recover()
  }

  /**
   * Forgets what was declared, and declares the topology again when the bus provisioned at startup, in case the broker
   * lost any of it. While the broker refuses it, `refusal` is set, and it's tried again in the background.
   * @param channel the channel to declare it on
   * @throws the broker's error if it's refused
   */
  async restore(channel: Channel): Promise<void> {
    this.assertedExchanges = {}
    this.assertedRetryQueues = new Set()
    if (!this.provisioned) {
      return
    }
    try {
      await this.declareTopology(channel, this.provisioned)
    } catch (error) {
      if (isRefused(error) && this.connection.recovery.enabled) {
        this.refused(error)
      }
      throw error
    }
    this.accepted()
  }

  /**
   * Checks the service queue exists, or declares it with the rest of the topology when the bus provisioned at startup,
   * on a channel of its own
   * @throws ResourcesNotProvisioned if the bus didn't provision at startup and the queue doesn't exist
   * @throws the broker's error if the queue can't be used, such as while its node is down
   */
  async restoreServiceQueue(): Promise<void> {
    if (this.provisioned) {
      const channel = await this.connection.openCheckChannel()
      try {
        await this.restore(channel)
      } finally {
        abandonChannel(channel)
      }
      return
    }
    const { queueName } = this.definition
    const [missing] = await this.findMissingResources([
      { kind: 'queue', name: queueName }
    ])
    if (missing) {
      throw isQueueUnavailable(missing.error, queueName)
        ? missing.error
        : new ResourcesNotProvisioned('RabbitMqTransport', [
            `RabbitMQ queue ${queueName}`
          ])
    }
    this.accepted()
  }

  /**
   * Checks the service queue exists. Consuming from a missing queue would make the broker close the transport's channel,
   * so it's checked on another first, even with `verifyResources` off. It needs no more permission than consuming
   * does.
   */
  async serviceQueueExists(): Promise<boolean> {
    const missing = await this.findMissingResources([
      { kind: 'queue', name: this.definition.queueName }
    ])
    return missing.length === 0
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
   * @param again whether to do it even if it was done before
   * @returns undefined when there's nothing to wait for
   * @throws ResourcesNotProvisioned if the bus didn't provision at startup and the exchange doesn't exist
   */
  ensureExchange(exchange: string, again: boolean): Promise<void> | undefined {
    if (again) {
      delete this.assertedExchanges[exchange]
      this.checkedResources.delete(`exchange:${exchange}`)
    }
    if (this.currentRefusal && this.isHandled(exchange)) {
      // It's declared with the topology, which the send waits for or is rejected by
      return undefined
    }
    const isKnown = this.provisioned
      ? this.assertedExchanges[exchange]
      : !this.verifyResources ||
        this.checkedResources.has(`exchange:${exchange}`)
    if (isKnown) {
      return undefined
    }
    let check = this.exchangeChecks.get(exchange)
    if (!check) {
      check = this.checkExchange(exchange).finally(() =>
        this.exchangeChecks.delete(exchange)
      )
      this.exchangeChecks.set(exchange, check)
    }
    return check
  }

  /**
   * Has a queue checked or declared again before it's next used
   */
  forgetQueue(queue: string): void {
    this.assertedRetryQueues.delete(queue)
    this.checkedResources.delete(`queue:${queue}`)
  }

  /**
   * Declares a retry queue the first time it's used, when the bus provisioned at startup, or otherwise checks once
   * that it exists, since the broker silently drops a message sent to a queue that doesn't
   * @throws ResourcesNotProvisioned if the bus didn't provision at startup and the queue doesn't exist
   */
  async ensureRetryQueue(retryQueue: string): Promise<void> {
    if (!this.provisioned) {
      await this.ensureExists({ kind: 'queue', name: retryQueue })
      return
    }
    if (!this.assertedRetryQueues.has(retryQueue)) {
      await this.declareOrCheck({ kind: 'queue', name: retryQueue }, channel =>
        this.assertRetryQueue(channel, retryQueue)
      )
      this.assertedRetryQueues.add(retryQueue)
    }
  }

  /**
   * Declares the dead letter queue without the rest of the topology
   */
  async declareDeadLetterQueue(): Promise<void> {
    const definition = this.definition
      .queueDefinitions()
      .find(({ name }) => name === this.definition.deadLetterQueueName)!
    await this.declareOrCheck(
      { kind: 'queue', name: definition.name },
      async channel => this.assertQueue(channel, definition)
    )
  }

  /**
   * The service queue is there again, with the rest of the topology if the transport declares it
   */
  private accepted(): void {
    if (!this.currentRefusal) {
      return
    }
    this.currentRefusal = undefined
    if (this.refusalLog.reset()) {
      this.logger.info('RabbitMQ topology restored', {
        queueName: this.definition.queueName
      })
    }
    this.watcher.topologyChanged()
  }

  /**
   * The broker refused to declare the topology
   */
  private refused(error: Error & { code: number }): void {
    const { queueName } = this.definition
    const wasTemporary = this.currentRefusal?.isTemporary
    const isTemporary = isTemporaryRefusal(error)
    this.currentRefusal = { queueName, isTemporary, error }
    if (wasTemporary !== undefined && wasTemporary !== isTemporary) {
      this.refusalLog.reset()
      this.watcher.topologyChanged()
    }
    this.refusalLog.log(
      isTemporary
        ? "RabbitMQ can't declare what the service queue needs, such as because the node that has it is down. Messages this service handles wait to be sent until it can. Trying again"
        : 'RabbitMQ refused to declare what the service queue needs. Messages this service handles are rejected until that is fixed, as they could be lost. Trying again',
      {
        queueName,
        waiting: this.watcher.heldCount(),
        error: serializeError(error)
      }
    )
    void this.recover()
  }

  /**
   * Declares the topology again until the broker accepts it, except while recovering the consumer does so
   */
  private async recover(): Promise<void> {
    if (this.isRecovering) {
      return
    }
    this.isRecovering = true
    let attempt = 1
    while (this.currentRefusal && this.connection.isRecoverable) {
      attempt = await this.connection.waitBeforeRecovering(attempt)
      if (
        this.currentRefusal &&
        !this.connection.isClosing &&
        !this.watcher.isRestoringConsumer()
      ) {
        // Logged when it's refused. Losing the channel is logged on its own.
        await this.restoreServiceQueue().catch(() => undefined)
      }
    }
    this.isRecovering = false
  }

  /**
   * Declares or checks an exchange on a channel of its own, and tries again if the channel is lost before the broker
   * answers
   */
  private async checkExchange(exchange: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        if (this.provisioned) {
          await this.declareOrCheck(
            { kind: 'exchange', name: exchange },
            channel => this.assertExchange(channel, exchange)
          )
          this.assertedExchanges[exchange] = true
        } else {
          await this.ensureExists({ kind: 'exchange', name: exchange })
        }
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
   * Checks once that an exchange or queue exists, on a channel of its own, since the broker closes the channel a
   * missing one is checked on. Nothing is checked with `verifyResources` off.
   * @throws ResourcesNotProvisioned if it doesn't
   * @throws RabbitMqResourceCheckRefused if the user has no permission to check it
   */
  private async ensureExists(resource: RabbitMqResource): Promise<void> {
    const key = `${resource.kind}:${resource.name}`
    if (!this.verifyResources || this.checkedResources.has(key)) {
      return
    }
    const [missing] = await this.findMissingResources([resource])
    if (missing) {
      throw new ResourcesNotProvisioned('RabbitMqTransport', [
        `RabbitMQ ${missing.kind} ${missing.name}`
      ])
    }
    this.checkedResources.add(key)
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
   * Declares the exchanges, queues and bindings of the topology
   */
  private async declareTopology(
    channel: Channel,
    topology: RabbitMqTopology
  ): Promise<void> {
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
    await channel.assertExchange(this.definition.retryQueueExchange, 'direct', {
      durable: true
    })

    await channel.assertExchange(
      this.definition.serviceQueueExchange,
      'direct',
      {
        durable: true
      }
    )
  }

  private async bindQueues(channel: Channel): Promise<void> {
    await channel.bindQueue(
      this.definition.retryQueue,
      this.definition.retryQueueExchange,
      'retry'
    )

    await channel.bindQueue(
      this.definition.deadLetterQueueName,
      this.definition.retryQueueExchange,
      'error'
    )

    await channel.bindQueue(
      this.definition.queueName,
      this.definition.serviceQueueExchange,
      ''
    )
  }

  private async createQueues(channel: Channel): Promise<void> {
    for (const queue of this.definition.queueDefinitions()) {
      if (!this.definition.retryQueues().includes(queue.name)) {
        await this.assertQueue(channel, queue)
      }
    }
  }

  private async assertExchange(
    channel: Channel,
    topicIdentifier: string
  ): Promise<void> {
    if (!this.assertedExchanges[topicIdentifier]) {
      this.logger.debug('Asserting exchange', { messageName: topicIdentifier })
      await channel.assertExchange(topicIdentifier, 'fanout', {
        durable: true
      })
      this.assertedExchanges[topicIdentifier] = true
    }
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
    if (this.assertedRetryQueues.has(retryQueue)) {
      return
    }
    this.logger.debug('Asserting retry queue', { retryQueue })
    await this.assertQueue(
      channel,
      this.definition.retryQueueDefinition(retryQueue)
    )
    this.assertedRetryQueues.add(retryQueue)
  }
}
