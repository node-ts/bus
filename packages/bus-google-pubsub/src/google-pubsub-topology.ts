import {
  JsonValue,
  ProvisioningPlan,
  TransportProvisionOptions
} from '@node-ts/bus-core'
import { ResourceNames } from './resource-names'

export const TRANSPORT_NAME = 'GooglePubSubTransport'

/**
 * How many times Pub/Sub delivers a message before it moves it to the dead letter queue itself, which is the most it allows.
 * It's only a backstop: the bus gives up on a message long before.
 */
const MAX_DELIVERY_ATTEMPTS = 100

/**
 * How long a dead letter is held once it's received, unless that's extended
 */
const DEAD_LETTER_ACK_DEADLINE_SECONDS = 60

/**
 * The longest Pub/Sub keeps a message
 */
export const MAX_RETENTION_SECONDS = 2_678_400

/**
 * Google's own account in the project, which moves messages to the dead letter queue. Without its roles, Pub/Sub counts
 * deliveries but goes on delivering. The number of the project isn't known here.
 */
const PUBSUB_SERVICE_ACCOUNT =
  'serviceAccount:service-PROJECT_NUMBER@gcp-sa-pubsub.iam.gserviceaccount.com'

/**
 * The settings of a subscription that `provision()` creates it with and keeps in step with
 */
export interface SubscriptionSettings {
  ackDeadlineSeconds: number
  retentionSeconds: number
  deadLetterPolicy?: { deadLetterTopic: string; maxDeliveryAttempts: number }
  /**
   * Has Pub/Sub say whether an acknowledgement counted
   */
  exactlyOnce: boolean
}

export interface PlannedSubscription {
  /**
   * Its path, such as `projects/shop/subscriptions/billing.queue`
   */
  name: string
  /**
   * The path of the topic it's attached to
   */
  topic: string
  settings: SubscriptionSettings
  /**
   * Whether the topic is managed outside the bus, as that of a custom handler is, so it isn't created
   */
  isExternal: boolean
}

/**
 * Everything the transport provisions
 */
export interface PubSubResources {
  /**
   * The topic of each message the bus handles or sends
   */
  messageTopics: string[]
  /**
   * The dead letter queue then the service's queue, unless the bus only sends
   */
  queues: PlannedSubscription[]
  /**
   * The subscription to each message the service handles
   */
  subscriptions: PlannedSubscription[]
}

/**
 * Works out which topics and subscriptions a bus needs, and the roles to use them. It makes no requests.
 */
export class GooglePubSubTopology {
  /**
   * @param names the names of the service's topics and subscriptions
   * @param ackDeadlineSeconds how long Pub/Sub holds a message for the service
   * @param retentionSeconds how long Pub/Sub keeps a message that isn't handled
   */
  constructor(
    private readonly names: ResourceNames,
    private readonly ackDeadlineSeconds: number,
    private readonly retentionSeconds: number
  ) {}

  /**
   * Works out every topic and subscription a bus needs
   */
  plan({
    handledMessageNames,
    topicIdentifiers,
    messageNames = [],
    sendOnly
  }: Pick<
    TransportProvisionOptions,
    'handledMessageNames' | 'topicIdentifiers' | 'sendOnly'
  > &
    Partial<Pick<TransportProvisionOptions, 'messageNames'>>): PubSubResources {
    const messageTopics = new Set(messageNames.map(this.topicOf))
    if (sendOnly) {
      return {
        messageTopics: [...messageTopics],
        queues: [],
        subscriptions: []
      }
    }
    const handledTopics = new Set(handledMessageNames.map(this.topicOf))
    handledTopics.forEach(topic => messageTopics.add(topic))
    const externalTopics = new Set(
      topicIdentifiers
        .map(identifier => this.names.externalTopicOf(identifier))
        .filter(topic => !handledTopics.has(topic))
    )
    const settings: SubscriptionSettings = {
      ackDeadlineSeconds: this.ackDeadlineSeconds,
      retentionSeconds: this.retentionSeconds,
      deadLetterPolicy: {
        deadLetterTopic: this.names.deadLetterTopic,
        maxDeliveryAttempts: MAX_DELIVERY_ATTEMPTS
      },
      exactlyOnce: false
    }
    const subscribe = (topic: string, isExternal: boolean) => ({
      name: this.names.subscriptionTo(topic),
      topic,
      settings,
      isExternal
    })
    return {
      messageTopics: [...messageTopics],
      queues: [
        {
          name: this.names.deadLetterSubscription,
          topic: this.names.deadLetterTopic,
          settings: {
            ackDeadlineSeconds: DEAD_LETTER_ACK_DEADLINE_SECONDS,
            retentionSeconds: MAX_RETENTION_SECONDS,
            exactlyOnce: true
          },
          isExternal: false
        },
        {
          name: this.names.queueSubscription,
          topic: this.names.queueTopic,
          settings,
          isExternal: false
        }
      ],
      subscriptions: [
        ...[...handledTopics].map(topic => subscribe(topic, false)),
        ...[...externalTopics].map(topic => subscribe(topic, true))
      ]
    }
  }

  /**
   * Describes the resources as `provision()` creates them, and the roles needed once they exist
   */
  toProvisioningPlan(
    resources: PubSubResources,
    options: Pick<
      TransportProvisionOptions,
      'sendsAnyMessage' | 'verifyMessageTopics'
    >
  ): ProvisioningPlan {
    return {
      adapter: TRANSPORT_NAME,
      resources: [
        ...resources.messageTopics.map(describeTopic),
        ...resources.queues.flatMap(queue => [
          describeTopic(queue.topic),
          describeSubscription(queue)
        ]),
        ...resources.subscriptions.map(describeSubscription)
      ],
      runtimePermissions: {
        format: 'gcp-iam',
        document: { bindings: this.bindings(resources, options) }
      }
    }
  }

  /**
   * The roles the service needs, each on one topic or subscription, and the two that Google's own account needs
   */
  private bindings(
    { messageTopics, queues, subscriptions }: PubSubResources,
    {
      sendsAnyMessage,
      verifyMessageTopics
    }: Pick<
      TransportProvisionOptions,
      'sendsAnyMessage' | 'verifyMessageTopics'
    >
  ): JsonValue[] {
    const bind = (role: string, resources: string[], member?: string) =>
      resources.map(resource => ({
        role: `roles/pubsub.${role}`,
        resource,
        ...(member ? { member } : {})
      }))
    const received = [...queues.slice(1), ...subscriptions].map(
      ({ name }) => name
    )
    const queueTopics = queues.map(({ topic }) => topic)
    return [
      // A role can't be given on topics by a pattern of their names
      ...bind(
        'publisher',
        sendsAnyMessage
          ? [this.names.project]
          : [...messageTopics, ...queueTopics]
      ),
      ...bind('subscriber', received),
      ...bind('viewer', [
        ...received,
        ...queues.slice(0, 1).map(({ name }) => name),
        ...(verifyMessageTopics ? messageTopics : [])
      ]),
      ...bind(
        'publisher',
        queues.slice(0, 1).map(({ topic }) => topic),
        PUBSUB_SERVICE_ACCOUNT
      ),
      ...bind('subscriber', received, PUBSUB_SERVICE_ACCOUNT)
    ]
  }

  private readonly topicOf = (messageName: string): string =>
    this.names.topicOf(messageName)
}

const describeTopic = (name: string) => ({ type: 'google-pubsub-topic', name })

const describeSubscription = ({
  name,
  topic,
  settings,
  isExternal
}: PlannedSubscription) => ({
  type: 'google-pubsub-subscription',
  name,
  properties: {
    topic,
    ackDeadlineSeconds: settings.ackDeadlineSeconds,
    messageRetentionSeconds: settings.retentionSeconds,
    ...(settings.deadLetterPolicy
      ? { deadLetterPolicy: { ...settings.deadLetterPolicy } }
      : {}),
    ...(settings.exactlyOnce ? { enableExactlyOnceDelivery: true } : {}),
    ...(isExternal ? { externalTopic: true } : {})
  }
})
