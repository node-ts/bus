import {
  JsonValue,
  Logger,
  ProvisioningPlan,
  serializeError,
  TransportProvisionOptions
} from '@node-ts/bus-core'
import { generatePolicy } from './generate-policy'
import { resolveTopicName as defaultResolveTopicName } from './queue-resolvers'
import { SqsResourceNames } from './sqs-resource-names'
import { SqsTransportConfiguration } from './sqs-transport-configuration'

type Seconds = number

const DEFAULT_MESSAGE_RETENTION: Seconds = 1209600

const DEFAULT_VISIBILITY_TIMEOUT = 30
/**
 * Higher than the default recoverability policy's 10 attempts, so the redrive policy only moves messages that crash
 * the process before the bus can settle them
 */
const DEFAULT_MAX_RECEIVE_COUNT = 15

export interface SqsTopic {
  topicName: string
  topicArn: string
}

interface SqsQueue {
  queueName: string
  queueArn: string
  /**
   * The attributes the queue is created with and kept in step with
   */
  attributes: Record<string, string>
}

/**
 * Everything the transport provisions
 */
export interface SqsResources {
  /**
   * The bus' own topics: one for each message it handles or has message types for
   */
  topics: SqsTopic[]
  /**
   * The dead letter queue then the service queue, unless the transport only sends
   */
  queues: SqsQueue[]
  /**
   * A subscription of the service queue to each topic it handles. `external` ones are to the topics of custom
   * handlers, which are managed outside the bus, so the bus only subscribes to them.
   */
  subscriptions: { topicArn: string; queueArn: string; external: boolean }[]
  /**
   * The access policy of the service queue, unless the transport only sends
   */
  queuePolicy?: string
  /**
   * Whether the bus may publish any message, such as a scheduler
   */
  sendsAnyMessage: boolean
  /**
   * Whether the bus checks that its topics exist when it initializes
   */
  verifyMessageTopics: boolean
}

/**
 * Works out every queue, topic, subscription and policy the bus needs
 * @param names the names, once they're resolved
 */
export const planResources = (
  names: SqsResourceNames,
  configuration: SqsTransportConfiguration,
  {
    handledMessageNames,
    topicIdentifiers,
    messageNames = [],
    sendOnly = false,
    sendsAnyMessage = false,
    verifyMessageTopics = false
  }: Pick<
    TransportProvisionOptions,
    'handledMessageNames' | 'topicIdentifiers'
  > &
    Partial<
      Pick<
        TransportProvisionOptions,
        'messageNames' | 'sendOnly' | 'sendsAnyMessage' | 'verifyMessageTopics'
      >
    >
): SqsResources => {
  const busManagedTopics = new Map<string, SqsTopic>()
  const addTopic = (messageName: string): string => {
    const topicName = names.topicName(messageName)
    const topicArn = names.topicArn(topicName)
    busManagedTopics.set(topicName, { topicName, topicArn })
    return topicArn
  }
  messageNames.forEach(addTopic)
  if (sendOnly) {
    return {
      topics: [...busManagedTopics.values()],
      queues: [],
      subscriptions: [],
      sendsAnyMessage,
      verifyMessageTopics
    }
  }

  const handledTopicArns = new Set(handledMessageNames.map(addTopic))
  // The topics of custom handlers are managed outside the bus, so they're only subscribed to, by their ARN
  const externalTopicArns = topicIdentifiers.filter(
    topicArn => !handledTopicArns.has(topicArn)
  )

  return {
    topics: [...busManagedTopics.values()],
    queues: [
      {
        queueName: names.deadLetterQueueName,
        queueArn: names.deadLetterQueueArn,
        attributes: {
          MessageRetentionPeriod: (
            configuration.messageRetentionPeriod ?? DEFAULT_MESSAGE_RETENTION
          ).toString()
        }
      },
      {
        queueName: names.queueName,
        queueArn: names.queueArn,
        attributes: {
          VisibilityTimeout: `${
            configuration.visibilityTimeout ?? DEFAULT_VISIBILITY_TIMEOUT
          }`,
          RedrivePolicy: JSON.stringify({
            maxReceiveCount:
              configuration.maxReceiveCount ?? DEFAULT_MAX_RECEIVE_COUNT,
            deadLetterTargetArn: names.deadLetterQueueArn
          })
        }
      }
    ],
    subscriptions: [
      ...[...handledTopicArns].map(topicArn => ({
        topicArn,
        queueArn: names.queueArn,
        external: false
      })),
      ...[...new Set(externalTopicArns)].map(topicArn => ({
        topicArn,
        queueArn: names.queueArn,
        external: true
      }))
    ],
    queuePolicy: (
      configuration.queuePolicy ||
      generatePolicy(configuration.awsAccountId!, configuration.awsRegion!)
    ).trim(),
    sendsAnyMessage,
    verifyMessageTopics
  }
}

/**
 * Describes what `provision()` creates, and an IAM policy of the permissions the transport needs at runtime
 */
export const describeProvisioning = (
  resources: SqsResources,
  names: SqsResourceNames,
  configuration: SqsTransportConfiguration,
  logger: Logger
): ProvisioningPlan => ({
  adapter: 'SqsTransport',
  resources: [
    ...resources.topics.map(({ topicName, topicArn }) => ({
      type: 'sns-topic',
      name: topicArn,
      properties: { topicName }
    })),
    ...resources.queues.map(({ queueName, queueArn, attributes }) => ({
      type: 'sqs-queue',
      name: queueArn,
      properties: { queueName, ...attributes }
    })),
    ...resources.subscriptions.map(({ topicArn, queueArn, external }) => ({
      type: 'sns-subscription',
      name: `${topicArn} -> ${queueArn}`,
      properties: {
        topicArn,
        protocol: 'sqs',
        endpoint: queueArn,
        ...(external ? { externalTopic: true } : {})
      }
    })),
    ...(resources.queuePolicy
      ? [
          {
            type: 'sqs-queue-policy',
            name: names.queueArn,
            properties: {
              policy: JSON.parse(resources.queuePolicy) as JsonValue
            }
          }
        ]
      : [])
  ],
  runtimePermissions: {
    format: 'iam-policy',
    document: runtimePolicy(resources, names, configuration, logger)
  }
})

/**
 * Finds the fixed prefix `resolveTopicName` adds to the default topic name, such as an environment, so a scheduler
 * can be allowed to publish to just the topics that start with it. A resolver that does anything else, such as
 * adding a suffix, can't be summed up by a prefix, so it gets none. Neither does a resolver that throws for the
 * made-up names it's probed with, such as one that only knows the bus' own messages.
 * @returns the prefix, or `''` when there's none or it can't be told
 */
const topicNamePrefix = (names: SqsResourceNames, logger: Logger): string => {
  const probes = ['node-ts-bus-probe-a', 'node-ts-bus-probe-b']
  const [firstProbe] = probes
  try {
    const firstTopicName = names.topicName(firstProbe)
    const firstDefault = defaultResolveTopicName(firstProbe)
    if (!firstTopicName.endsWith(firstDefault)) {
      return ''
    }
    const prefix = firstTopicName.slice(
      0,
      firstTopicName.length - firstDefault.length
    )
    const isFixedPrefix = probes.every(
      probe =>
        names.topicName(probe) === prefix + defaultResolveTopicName(probe)
    )
    return isFixedPrefix ? prefix : ''
  } catch (error) {
    logger.warn(
      "Couldn't find a topic name prefix for the scheduler's publish permission, since resolveTopicName threw for a made-up message name. The runtime policy allows publishing to every topic in the account and region; narrow it by hand if that's too broad.",
      { probes, error: serializeError(error) }
    )
    return ''
  }
}

/**
 * The IAM policy of the least the transport needs at runtime, once its resources are provisioned. Each topic is
 * listed once, for publishing, or every topic in the account and region when the bus may publish any message.
 */
const runtimePolicy = (
  resources: SqsResources,
  names: SqsResourceNames,
  configuration: SqsTransportConfiguration,
  logger: Logger
): JsonValue => {
  const publishTargets = resources.sendsAnyMessage
    ? [names.topicArn(`${topicNamePrefix(names, logger)}*`)]
    : resources.topics.map(({ topicArn }) => topicArn)
  const statements: JsonValue[] = []
  if (publishTargets.length) {
    statements.push({
      Sid: 'PublishMessages',
      Effect: 'Allow',
      Action: ['sns:Publish'],
      Resource: publishTargets
    })
  }
  if (resources.verifyMessageTopics && resources.topics.length) {
    statements.push({
      Sid: 'VerifyTopics',
      Effect: 'Allow',
      Action: ['sns:GetTopicAttributes'],
      Resource: resources.topics.map(({ topicArn }) => topicArn)
    })
  }
  if (resources.queues.length) {
    statements.push({
      Sid: 'ReceiveMessages',
      Effect: 'Allow',
      Action: [
        'sqs:ReceiveMessage',
        'sqs:DeleteMessage',
        'sqs:ChangeMessageVisibility',
        // To renew messages by the queue's own visibility timeout
        'sqs:GetQueueAttributes'
      ],
      Resource: [names.queueArn]
    })
    statements.push({
      Sid: 'DeadLetterMessages',
      Effect: 'Allow',
      Action: ['sqs:SendMessage'],
      Resource: [names.deadLetterQueueArn]
    })
    statements.push({
      Sid: 'VerifyQueues',
      Effect: 'Allow',
      Action: configuration.verifyQueuePolicy
        ? ['sqs:GetQueueUrl', 'sqs:GetQueueAttributes']
        : ['sqs:GetQueueUrl'],
      Resource: resources.queues.map(({ queueArn }) => queueArn)
    })
  }
  if (resources.subscriptions.length) {
    statements.push({
      Sid: 'VerifySubscriptions',
      Effect: 'Allow',
      Action: ['sns:ListSubscriptionsByTopic'],
      Resource: resources.subscriptions.map(({ topicArn }) => topicArn)
    })
  }
  return { Version: '2012-10-17', Statement: statements }
}
