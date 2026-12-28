import {
  DEFAULT_DEAD_LETTER_QUEUE_NAME,
  JsonValue,
  ProvisionedResource,
  ProvisioningPlan,
  TransportProvisionOptions
} from '@node-ts/bus-core'
import { AzureServiceBusTransportConfiguration } from './azure-service-bus-transport-configuration'
import {
  resolveTopicName as defaultResolveTopicName,
  resolveSubscriptionName
} from './entity-names'

export const TRANSPORT_NAME = 'AzureServiceBusTransport'
const DEFAULT_LOCK_DURATION = 'PT1M'
export const DEFAULT_MAX_DELIVERY_COUNT = 10

/**
 * Azure's built-in Service Bus roles
 */
const ROLES = {
  owner: {
    role: 'Azure Service Bus Data Owner',
    roleDefinitionId: '090c5cfd-751d-490a-894a-3ce6f1109419'
  },
  receiver: {
    role: 'Azure Service Bus Data Receiver',
    roleDefinitionId: '4f6d3b9b-027b-4f4c-9142-0e5a2a2247e0'
  },
  sender: {
    role: 'Azure Service Bus Data Sender',
    roleDefinitionId: '69a216fc-b8fb-44d8-bc22-1f3c2cd27a39'
  }
} as const

export interface ServiceBusQueue {
  name: string
  /**
   * The settings the queue is created with and kept in step with
   */
  properties: {
    lockDuration?: string
    maxDeliveryCount?: number
    forwardDeadLetteredMessagesTo?: string
  }
}

export interface ServiceBusSubscription {
  topicName: string
  subscriptionName: string
  forwardTo: string
  forwardDeadLetteredMessagesTo: string
  /**
   * Whether the topic is managed outside the bus, as the topic of a custom handler is, so it isn't created
   */
  external: boolean
}

/**
 * Everything the transport provisions
 */
export interface ServiceBusResources {
  /**
   * The bus' own topics: one for each message it handles or has message types for
   */
  topics: string[]
  /**
   * The dead letter queue then the service queue, unless the transport only sends
   */
  queues: ServiceBusQueue[]
  /**
   * A subscription on each topic the service handles, forwarding into the service queue
   */
  subscriptions: ServiceBusSubscription[]
  sendOnly: boolean
  sendsAnyMessage: boolean
}

/**
 * Works out the names and settings of the topics, queues and subscriptions, and the roles the transport needs. It makes no
 * calls to Service Bus.
 */
export class AzureServiceBusTopology {
  /**
   * The name of the service queue
   */
  readonly queueName: string
  readonly deadLetterQueueName: string
  /**
   * Maps a message name to the name of the topic it's sent to
   */
  readonly resolveTopicName: (messageName: string) => string

  constructor(
    private readonly configuration: AzureServiceBusTransportConfiguration
  ) {
    this.queueName = configuration.queueName
    this.deadLetterQueueName =
      configuration.deadLetterQueueName || DEFAULT_DEAD_LETTER_QUEUE_NAME
    this.resolveTopicName =
      configuration.resolveTopicName ?? defaultResolveTopicName
  }

  /**
   * Works out every topic, queue and subscription the bus needs
   */
  planResources({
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
    >): ServiceBusResources {
    const topics = new Set(
      messageNames.map(name => this.resolveTopicName(name))
    )
    if (sendOnly) {
      return {
        topics: [...topics],
        queues: [],
        subscriptions: [],
        sendOnly,
        sendsAnyMessage
      }
    }
    const handledTopics = new Set(
      handledMessageNames.map(name => this.resolveTopicName(name))
    )
    handledTopics.forEach(topicName => topics.add(topicName))
    // The topics of custom handlers are managed outside the bus, so they're only subscribed to
    const externalTopics = new Set(
      topicIdentifiers.filter(topicName => !handledTopics.has(topicName))
    )
    const subscriptionName = resolveSubscriptionName(this.queueName)
    const toSubscription = (
      topicName: string,
      external: boolean
    ): ServiceBusSubscription => ({
      topicName,
      subscriptionName,
      forwardTo: this.queueName,
      forwardDeadLetteredMessagesTo: this.deadLetterQueueName,
      external
    })
    return {
      topics: [...topics],
      queues: [
        { name: this.deadLetterQueueName, properties: {} },
        {
          name: this.queueName,
          properties: {
            lockDuration:
              this.configuration.lockDuration ?? DEFAULT_LOCK_DURATION,
            maxDeliveryCount:
              this.configuration.maxDeliveryCount ?? DEFAULT_MAX_DELIVERY_COUNT,
            forwardDeadLetteredMessagesTo: this.deadLetterQueueName
          }
        }
      ],
      subscriptions: [
        ...[...handledTopics].map(topicName =>
          toSubscription(topicName, false)
        ),
        ...[...externalTopics].map(topicName => toSubscription(topicName, true))
      ],
      sendOnly,
      sendsAnyMessage
    }
  }

  /**
   * Describes the resources as `provision()` creates them, and the roles the transport needs once they exist
   */
  toProvisioningPlan(resources: ServiceBusResources): ProvisioningPlan {
    return {
      adapter: TRANSPORT_NAME,
      resources: describeResources(resources),
      runtimePermissions: {
        format: 'azure-rbac',
        document: this.runtimeRoleAssignments(resources)
      }
    }
  }

  /**
   * The Azure role assignments of the least the transport needs at runtime, once its resources are provisioned. Each
   * scope is relative to the namespace's resource ID, and `''` is the namespace itself.
   */
  private runtimeRoleAssignments(resources: ServiceBusResources): JsonValue {
    const roleAssignments: JsonValue[] = []
    const assign = (role: (typeof ROLES)[keyof typeof ROLES], scope: string) =>
      roleAssignments.push({ ...role, scope })
    if (!resources.sendOnly) {
      // Receiving and checking the queue exists, and scheduling retries on it
      assign(ROLES.receiver, `/queues/${this.queueName}`)
      assign(ROLES.sender, `/queues/${this.queueName}`)
    }
    if (resources.sendsAnyMessage) {
      // Role assignments can't be scoped to a pattern of topic names
      assign(ROLES.sender, '')
    } else {
      resources.topics.forEach(topicName =>
        assign(ROLES.sender, `/topics/${topicName}`)
      )
    }
    if (this.configuration.verifySubscriptions && !resources.sendOnly) {
      // Reading entities through the administration client needs the Data Owner role
      assign(ROLES.owner, `/queues/${this.deadLetterQueueName}`)
      new Set(
        resources.subscriptions.map(({ topicName }) => topicName)
      ).forEach(topicName => assign(ROLES.owner, `/topics/${topicName}`))
    }
    return { roleAssignments }
  }
}

/**
 * Lists the plan's resources, as `provision()` creates them
 */
const describeResources = (
  resources: ServiceBusResources
): ProvisionedResource[] => [
  ...resources.topics.map(topicName => ({
    type: 'azure-service-bus-topic',
    name: topicName
  })),
  ...resources.queues.map(({ name, properties }) => ({
    type: 'azure-service-bus-queue',
    name,
    properties: { ...properties }
  })),
  ...resources.subscriptions.map(
    ({ topicName, subscriptionName, forwardTo, external, ...rest }) => ({
      type: 'azure-service-bus-subscription',
      name: `${topicName}/subscriptions/${subscriptionName}`,
      properties: {
        topicName,
        subscriptionName,
        forwardTo,
        forwardDeadLetteredMessagesTo: rest.forwardDeadLetteredMessagesTo,
        ...(external ? { externalTopic: true } : {})
      }
    })
  )
]
