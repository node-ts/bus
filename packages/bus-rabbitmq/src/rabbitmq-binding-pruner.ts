import {
  Logger,
  ProvisionedResource,
  PruneResourcesMissing,
  PruningPlan,
  serializeError,
  TransportPruneOptions
} from '@node-ts/bus-core'
import { Channel } from 'amqplib'
import {
  RabbitMqManagementBinding,
  RabbitMqManagementClient
} from './rabbitmq-management-client'
import { DEFAULT_EXCHANGE } from './rabbitmq-publisher'
import { RabbitMqTopologyDefinition } from './rabbitmq-topology'

/**
 * Finds and removes the bindings of the service queue that the bus no longer needs. It lists them with the management API,
 * since AMQP can't, and unbinds them over AMQP.
 */
export class RabbitMqBindingPruner {
  /**
   * @param definition the names of the transport's queues and exchanges
   * @param createChannel opens a channel to unbind on
   * @param createManagementClient creates the client that lists bindings, or throws if the transport has no `managementUrl`
   * @param logger the transport's logger
   */
  constructor(
    private readonly definition: RabbitMqTopologyDefinition,
    private readonly createChannel: () => Promise<Channel>,
    private readonly createManagementClient: () => RabbitMqManagementClient,
    private readonly logger: Logger
  ) {}

  /**
   * Finds the bindings, and with `apply`, removes them (see `RabbitMqTransport.prune`)
   */
  async prune(options: TransportPruneOptions): Promise<PruningPlan> {
    const plan: PruningPlan = {
      adapter: 'RabbitMqTransport',
      resources: [],
      removed: [],
      failed: [],
      notFound: []
    }
    // A send-only transport has no queue, so nothing is bound to anything
    if (options.sendOnly) {
      return plan
    }
    const { queueName } = this.definition
    const management = this.createManagementClient()
    const handledExchanges = new Set(
      this.definition.plan(options).handledExchanges
    )
    const bindings = await management.getQueueBindings(queueName)
    if (!bindings && !options.allowMissing) {
      throw new PruneResourcesMissing('RabbitMqTransport', [
        `RabbitMQ queue ${queueName} on the vhost of connectionString`
      ])
    }
    const boundExchanges = new Set(bindings?.map(({ source }) => source))
    const describeMissing = (exchanges: Iterable<string>, note = '') =>
      [...exchanges]
        .filter(exchange => !boundExchanges.has(exchange))
        .map(exchange => `RabbitMQ binding ${exchange} -> ${queueName}${note}`)
    const missing = [
      ...(options.allowMissing ? [] : describeMissing(handledExchanges)),
      ...describeMissing(options.keep, ' (to keep)')
    ]
    if (missing.length) {
      throw new PruneResourcesMissing('RabbitMqTransport', missing)
    }
    if (!bindings) {
      this.logger.warn(
        "The service queue doesn't exist on the vhost of connectionString, so it has no bindings to prune",
        { queueName }
      )
      plan.notFound = options.only ? this.approvedBindings(options.only) : []
      return plan
    }
    const candidates = bindings.filter(
      binding =>
        this.isBusShapedBinding(binding) &&
        !handledExchanges.has(binding.source) &&
        !options.keep.includes(binding.source)
    )
    const exchanges = await Promise.all(
      candidates.map(async ({ source }) => management.getExchange(source))
    )
    const orphanedExchanges = [
      ...new Set(
        candidates
          .filter((_, index) => exchanges[index]?.type === 'fanout')
          .map(({ source }) => source)
      )
    ]
    const toResource = (exchange: string): ProvisionedResource => ({
      type: 'rabbitmq-binding',
      name: `${exchange} -> ${queueName}`,
      properties: { exchange, queue: queueName, routingKey: '' }
    })

    if (options.only) {
      const approved = this.approvedBindings(options.only)
      const approvedExchanges = new Set(
        approved.map(({ properties }) => properties!.exchange as string)
      )
      plan.resources = orphanedExchanges
        .filter(exchange => approvedExchanges.has(exchange))
        .map(toResource)
      plan.notFound = approved.filter(
        ({ properties }) =>
          !orphanedExchanges.includes(properties!.exchange as string)
      )
      const unapproved = orphanedExchanges.length - plan.resources.length
      if (unapproved) {
        this.logger.warn(
          "Leaving bindings the bus no longer needs that weren't approved, since they were found after the approved list was made. Prune again to remove them.",
          { queueName, bindings: unapproved }
        )
      }
    } else {
      plan.resources = orphanedExchanges.map(toResource)
    }
    if (!options.apply || !plan.resources.length) {
      return plan
    }

    this.logger.info('Removing bindings the bus no longer needs', {
      queueName,
      exchanges: plan.resources.map(({ properties }) => properties!.exchange)
    })
    for (const resource of plan.resources) {
      try {
        await this.unbindFromExchange(resource.properties!.exchange as string)
        plan.removed.push(resource)
      } catch (error) {
        this.logger.error('Unbinding exchange from queue failed', {
          exchange: resource.properties!.exchange,
          queueName,
          error: serializeError(error)
        })
        plan.failed.push({ resource, error })
      }
    }
    return plan
  }

  /**
   * Unbinds the service queue from an exchange, on a channel of its own, since the broker closes a channel whose
   * unbind it refuses
   */
  private async unbindFromExchange(exchange: string): Promise<void> {
    const { queueName } = this.definition
    this.logger.info('Unbinding exchange from queue', { exchange, queueName })
    const channel = await this.createChannel()
    channel.on('error', error =>
      this.logger.warn('RabbitMQ channel error while pruning', {
        exchange,
        error: serializeError(error)
      })
    )
    try {
      await channel.unbindQueue(queueName, exchange, '')
    } finally {
      await channel.close().catch(() => undefined)
    }
  }

  /**
   * The approved resources that are bindings of the service queue
   */
  private approvedBindings(only: ProvisionedResource[]): ProvisionedResource[] {
    return only.filter(
      ({ type, properties }) =>
        type === 'rabbitmq-binding' &&
        properties?.queue === this.definition.queueName &&
        typeof properties.exchange === 'string'
    )
  }

  /**
   * Whether a binding is to the service queue, and shaped like those `provision()` makes from a message's exchange:
   * from a named exchange other than the queue's own, with an empty routing key and no arguments
   */
  private isBusShapedBinding(binding: RabbitMqManagementBinding): boolean {
    return (
      binding.destination_type === 'queue' &&
      binding.destination === this.definition.queueName &&
      binding.source !== DEFAULT_EXCHANGE &&
      binding.source !== this.definition.serviceQueueExchange &&
      binding.routing_key === '' &&
      Object.keys(binding.arguments ?? {}).length === 0
    )
  }
}
