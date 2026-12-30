import {
  Logger,
  ProvisioningPlan,
  ResourcesNotProvisioned,
  TransportInitializationOptions,
  TransportProvisionOptions
} from '@node-ts/bus-core'
import { AzureServiceBusClients } from './azure-service-bus-clients'
import {
  AzureServiceBusTopology,
  ServiceBusQueue,
  ServiceBusResources,
  ServiceBusSubscription,
  TRANSPORT_NAME
} from './azure-service-bus-topology'
import { AzureServiceBusTransportConfiguration } from './azure-service-bus-transport-configuration'
import { isAccessDenied, isEntityMissing } from './client-error'
import {
  AzureServiceBusTierNotSupported,
  AzureServiceBusTopicCheckRefused
} from './error'
import { mapWithConcurrency } from './map-with-concurrency'

/**
 * The most administration calls `provision()` and `initialize()` make at once, to stay clear of throttling
 */
const ADMINISTRATION_CONCURRENCY = 10

/**
 * Creates the topics, queues and subscriptions the bus needs, and checks they exist
 */
export class AzureServiceBusProvisioner {
  /**
   * Topics that are known to exist, so an auto-provisioned send doesn't create them again
   */
  private readonly knownTopics = new Set<string>()

  constructor(
    private readonly clients: AzureServiceBusClients,
    private readonly topology: AzureServiceBusTopology,
    private readonly configuration: AzureServiceBusTransportConfiguration,
    private readonly logger: Logger
  ) {}

  /**
   * Checks the service queue exists, with a peek that only needs the Listen right, and with `verifySubscriptions` the
   * dead letter queue and subscriptions too, through the administration client
   * @throws ResourcesNotProvisioned naming everything that's missing
   */
  async check(options: TransportInitializationOptions): Promise<void> {
    this.logger.info('Checking Service Bus resources exist', {
      queueName: this.topology.queueName,
      verifySubscriptions: !!this.configuration.verifySubscriptions
    })
    const missingResources: string[] = []
    if (!(await this.queueExists(this.topology.queueName))) {
      missingResources.push(`Service Bus queue ${this.topology.queueName}`)
    }
    if (this.configuration.verifySubscriptions) {
      missingResources.push(
        ...(await this.findMissingSubscriptions(
          this.topology.planResources(options)
        ))
      )
    }
    if (missingResources.length) {
      throw new ResourcesNotProvisioned(TRANSPORT_NAME, missingResources)
    }
  }

  /**
   * Creates what's missing, and updates the settings the transport relies on where they differ. A dry run makes no calls.
   * @returns what the bus needs
   * @throws AzureServiceBusTierNotSupported if the namespace is on the Basic tier
   */
  async provision(
    options: TransportProvisionOptions
  ): Promise<ProvisioningPlan> {
    const resources = this.topology.planResources(options)
    const plan = this.topology.toProvisioningPlan(resources)
    if (options.dryRun) {
      return plan
    }

    const administrationClient = this.clients.getAdministrationClient()
    this.logger.info('Provisioning Service Bus resources', {
      resources: plan.resources.length
    })
    const namespace = await administrationClient.getNamespaceProperties()
    if (namespace.messagingSku === 'Basic') {
      throw new AzureServiceBusTierNotSupported(
        namespace.name,
        namespace.messagingSku
      )
    }
    await mapWithConcurrency(
      resources.topics,
      ADMINISTRATION_CONCURRENCY,
      async topicName => this.createTopic(topicName)
    )
    resources.topics.forEach(topicName => this.knownTopics.add(topicName))
    // A queue that forwards must be created after the queue it forwards to
    for (const queue of resources.queues) {
      await this.createOrUpdateQueue(queue)
    }
    await mapWithConcurrency(
      resources.subscriptions,
      ADMINISTRATION_CONCURRENCY,
      async subscription => this.createOrUpdateSubscription(subscription)
    )
    return plan
  }

  /**
   * Creates a topic, unless it's known to exist
   */
  async createTopicOnce(topicName: string): Promise<void> {
    if (!this.knownTopics.has(topicName)) {
      await this.createTopic(topicName)
      this.knownTopics.add(topicName)
    }
  }

  /**
   * Finds which messages have no topic. Getting an empty batch opens a link to the topic, which only needs the Send
   * right, and sends nothing.
   * @returns a description of each topic that doesn't exist
   * @throws AzureServiceBusTopicCheckRefused naming each topic that the service isn't allowed to send to
   */
  async findMissingTopics(messageNames: string[]): Promise<string[]> {
    const topicNames = new Set(
      messageNames.map(name => this.topology.resolveTopicName(name))
    )
    const missing: string[] = []
    const refused: string[] = []
    let refusal: Error | undefined
    await mapWithConcurrency(
      [...topicNames],
      ADMINISTRATION_CONCURRENCY,
      async topicName => {
        const sender = this.clients.getClient().createSender(topicName)
        try {
          await sender.createMessageBatch({ abortSignal: this.clients.closed })
        } catch (error) {
          if (isEntityMissing(error)) {
            missing.push(topicName)
          } else if (isAccessDenied(error)) {
            refused.push(topicName)
            refusal = error
          } else {
            throw error
          }
        } finally {
          await sender.close().catch(() => undefined)
        }
      }
    )
    if (refused.length) {
      throw new AzureServiceBusTopicCheckRefused(
        refused.sort(),
        missing.sort(),
        { cause: refusal }
      )
    }
    return missing.sort().map(topicName => `Service Bus topic ${topicName}`)
  }

  /**
   * Checks a queue exists with a peek, which only needs the Listen right
   * @returns false if Service Bus reports that it doesn't
   */
  private async queueExists(queueName: string): Promise<boolean> {
    const receiver = this.clients.getClient().createReceiver(queueName)
    try {
      await receiver.peekMessages(1, { abortSignal: this.clients.closed })
      return true
    } catch (error) {
      if (isEntityMissing(error)) {
        return false
      }
      throw error
    } finally {
      await receiver.close().catch(() => undefined)
    }
  }

  /**
   * Checks the dead letter queue, and the topic and subscription of each topic the service handles, through the
   * administration client, and that each subscription forwards where the transport needs it to
   * @returns the description of each one that's missing
   */
  private async findMissingSubscriptions(
    resources: ServiceBusResources
  ): Promise<string[]> {
    const administrationClient = this.clients.getAdministrationClient()
    const missingResources: string[] = []
    if (
      !(await administrationClient.queueExists(
        this.topology.deadLetterQueueName
      ))
    ) {
      missingResources.push(
        `Service Bus queue ${this.topology.deadLetterQueueName}`
      )
    }
    const subscriptionChecks = await mapWithConcurrency(
      resources.subscriptions,
      ADMINISTRATION_CONCURRENCY,
      async ({
        topicName,
        subscriptionName,
        forwardTo,
        forwardDeadLetteredMessagesTo
      }) => {
        const subscription = `Service Bus subscription ${subscriptionName} on topic ${topicName}`
        if (!(await administrationClient.topicExists(topicName))) {
          return [`Service Bus topic ${topicName}`, subscription]
        }
        if (
          !(await administrationClient.subscriptionExists(
            topicName,
            subscriptionName
          ))
        ) {
          return [subscription]
        }
        const existing = await administrationClient.getSubscription(
          topicName,
          subscriptionName
        )
        return settingsDiffer(existing, {
          forwardTo,
          forwardDeadLetteredMessagesTo
        })
          ? [
              `${subscription}, forwarding to ${forwardTo} and its dead letters to ${forwardDeadLetteredMessagesTo}`
            ]
          : []
      }
    )
    return [...missingResources, ...subscriptionChecks.flat()]
  }

  /**
   * Creates a topic, or leaves it as it is if it exists
   */
  private async createTopic(topicName: string): Promise<void> {
    this.logger.debug("Creating Service Bus topic if it doesn't exist", {
      topicName
    })
    await ignoreAlreadyExists(
      this.clients.getAdministrationClient().createTopic(topicName)
    )
  }

  /**
   * Creates a queue, or updates the settings the transport relies on if it exists with others
   */
  private async createOrUpdateQueue({
    name,
    properties
  }: ServiceBusQueue): Promise<void> {
    const administrationClient = this.clients.getAdministrationClient()
    this.logger.info('Creating Service Bus queue', {
      queueName: name,
      properties
    })
    const created = await ignoreAlreadyExists(
      administrationClient.createQueue(name, properties)
    )
    if (created || !Object.keys(properties).length) {
      return
    }
    const existing = await administrationClient.getQueue(name)
    if (!settingsDiffer(existing, properties)) {
      return
    }
    this.logger.info('Updating Service Bus queue settings', {
      queueName: name,
      properties
    })
    await administrationClient.updateQueue({ ...existing, ...properties })
  }

  /**
   * Creates a subscription, or updates where it forwards to if it exists and forwards elsewhere
   */
  private async createOrUpdateSubscription({
    topicName,
    subscriptionName,
    forwardTo,
    forwardDeadLetteredMessagesTo
  }: ServiceBusSubscription): Promise<void> {
    const administrationClient = this.clients.getAdministrationClient()
    const properties = { forwardTo, forwardDeadLetteredMessagesTo }
    this.logger.info('Creating Service Bus subscription', {
      topicName,
      subscriptionName,
      properties
    })
    const created = await ignoreAlreadyExists(
      administrationClient.createSubscription(
        topicName,
        subscriptionName,
        properties
      )
    )
    if (created) {
      return
    }
    const existing = await administrationClient.getSubscription(
      topicName,
      subscriptionName
    )
    if (!settingsDiffer(existing, properties)) {
      return
    }
    this.logger.info('Updating Service Bus subscription settings', {
      topicName,
      subscriptionName,
      properties
    })
    await administrationClient.updateSubscription({
      ...existing,
      ...properties
    })
  }
}

/**
 * Compares the settings the transport relies on with what an entity has. Entity names are compared without case,
 * and by their last segment, since Service Bus may report a forwarding target as a full URL.
 */
const settingsDiffer = (
  existing: object,
  expected: Record<string, string | number | undefined>
): boolean =>
  Object.entries(expected).some(([key, value]) => {
    const actual = (existing as Record<string, unknown>)[key]
    if (typeof value === 'string' && key.startsWith('forward')) {
      return toEntityName(actual) !== toEntityName(value)
    }
    return actual !== value
  })

const toEntityName = (value: unknown): string =>
  typeof value === 'string'
    ? (value.split('/').filter(Boolean).pop() ?? '').toLowerCase()
    : ''

/**
 * Runs an administration call that creates an entity, treating a conflict because it exists as success
 * @returns whether the entity was created
 */
const ignoreAlreadyExists = async (
  create: Promise<unknown>
): Promise<boolean> => {
  try {
    await create
    return true
  } catch (error) {
    const { statusCode, code } = error as { statusCode?: number; code?: string }
    if (statusCode === 409 || code === 'MessageEntityAlreadyExistsError') {
      return false
    }
    throw error
  }
}
