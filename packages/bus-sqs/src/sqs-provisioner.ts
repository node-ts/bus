import {
  CreateTopicCommand,
  GetTopicAttributesCommand,
  SNSClient,
  SubscribeCommand
} from '@aws-sdk/client-sns'
import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  QueueAttributeName,
  SetQueueAttributesCommand,
  SQSClient
} from '@aws-sdk/client-sqs'
import { parse } from '@aws-sdk/util-arn-parser'
import {
  Logger,
  Milliseconds,
  ResourcesNotProvisioned,
  serializeError,
  TransportProvisionOptions
} from '@node-ts/bus-core'
import {
  isQueueMissing,
  isRefusedBySnsPolicy,
  isTopicMissing
} from './aws-error'
import { checkSubscription, SubscriptionCheck } from './check-subscription'
import { SqsTopicCheckRefused } from './error'
import { SqsResourceNames } from './sqs-resource-names'
import { SqsResources } from './sqs-topology'
import { SqsTransportConfiguration } from './sqs-transport-configuration'
import { mapWithConcurrency, VERIFY_CONCURRENCY } from './with-concurrency'

/**
 * What a queue does with a message that's received
 */
export interface QueueSettings {
  /**
   * How long it's hidden from other receivers
   */
  readonly visibilityTimeout: Milliseconds
  /**
   * Whether SQS moves it to another queue, whichever that is, once it was received too often
   */
  readonly hasRedrivePolicy: boolean
}

/**
 * Creates the queues, topics and subscriptions the bus needs, and checks they exist
 */
export class SqsProvisioner {
  /**
   * The ARN of the topic of each message that has had one created, so sending the message again doesn't create it again
   */
  private readonly registeredMessages: Record<string, string> = {}

  constructor(
    private readonly sqs: SQSClient,
    private readonly sns: SNSClient,
    private readonly names: SqsResourceNames,
    private readonly configuration: SqsTransportConfiguration,
    private readonly logger: Logger
  ) {}

  /**
   * Checks the queues and subscriptions exist, and the queue's policy with `verifyQueuePolicy`, with read-only calls
   * @throws ResourcesNotProvisioned naming everything that's missing
   */
  async verify(resources: SqsResources): Promise<void> {
    this.logger.info('Checking SQS and SNS resources exist', {
      queues: resources.queues.length,
      subscriptions: resources.subscriptions.length
    })
    const queueChecks = await mapWithConcurrency(
      resources.queues,
      VERIFY_CONCURRENCY,
      async queue =>
        (await this.queueExists(queue.queueArn))
          ? []
          : [`SQS queue ${queue.queueArn}`]
    )
    const subscriptionChecks = await mapWithConcurrency(
      resources.subscriptions,
      VERIFY_CONCURRENCY,
      async ({ topicArn, queueArn, external }) => {
        const check = await checkSubscription(
          this.sns,
          this.logger,
          topicArn,
          queueArn,
          external
        )
        switch (check) {
          case SubscriptionCheck.TopicMissing:
            return [
              `SNS topic ${topicArn}`,
              `SNS subscription of ${queueArn} to ${topicArn}`
            ]
          case SubscriptionCheck.SubscriptionMissing:
            return [`SNS subscription of ${queueArn} to ${topicArn}`]
          default:
            return []
        }
      }
    )
    const policyCheck =
      this.configuration.verifyQueuePolicy &&
      !(await this.queueHasPolicy(this.names.queueUrl))
        ? [`SQS queue policy of ${this.names.queueArn}`]
        : []
    const missingResources = [
      ...queueChecks.flat(),
      ...subscriptionChecks.flat(),
      ...policyCheck
    ]
    if (missingResources.length) {
      throw new ResourcesNotProvisioned('SqsTransport', missingResources)
    }
  }

  /**
   * Finds which messages have no topic, with `GetTopicAttributes`
   * @returns a description of each topic that doesn't exist
   * @throws SqsTopicCheckRefused naming each topic that SNS doesn't allow the service to check
   */
  async findMissingTopics(messageNames: string[]): Promise<string[]> {
    const topicArns = new Set(
      messageNames.map(name => this.names.topicArn(this.names.topicName(name)))
    )
    const missing: string[] = []
    const refused: string[] = []
    let refusal: Error | undefined
    await mapWithConcurrency(
      [...topicArns],
      VERIFY_CONCURRENCY,
      async topicArn => {
        try {
          await this.sns.send(
            new GetTopicAttributesCommand({ TopicArn: topicArn })
          )
        } catch (error) {
          if (isTopicMissing(error)) {
            missing.push(topicArn)
          } else if (isRefusedBySnsPolicy(error)) {
            refused.push(topicArn)
            refusal = error
          } else {
            throw error
          }
        }
      }
    )
    if (refused.length) {
      throw new SqsTopicCheckRefused(refused.sort(), missing.sort(), {
        cause: refusal
      })
    }
    return missing.sort().map(topicArn => `SNS topic ${topicArn}`)
  }

  /**
   * Creates the topics, and unless the transport only sends, the queues, subscriptions and queue policy. What exists
   * is left as it is, except the queue policy and attributes, which are updated.
   */
  async provision(
    resources: SqsResources,
    options: Pick<
      TransportProvisionOptions,
      'handledMessageNames' | 'messageNames' | 'sendOnly'
    >
  ): Promise<void> {
    await Promise.all(
      resources.topics.map(async ({ topicName }) =>
        this.createSnsTopic(topicName)
      )
    )
    // Publishing these messages doesn't create their topics again when the bus provisions at startup
    for (const messageName of [
      ...options.messageNames,
      ...options.handledMessageNames
    ]) {
      this.registeredMessages[messageName] = this.names.topicArn(
        this.names.topicName(messageName)
      )
    }
    if (options.sendOnly) {
      return
    }
    for (const queue of resources.queues) {
      await this.createSqsQueue(queue.queueName, queue.attributes)
    }
    await Promise.all(
      resources.subscriptions.map(async ({ topicArn, queueArn }) =>
        this.subscribeToTopic(queueArn, topicArn)
      )
    )
    const serviceQueue = resources.queues.find(
      queue => queue.queueArn === this.names.queueArn
    )!
    this.logger.info('Setting the access policy of the queue', {
      policy: resources.queuePolicy,
      serviceQueueUrl: this.names.queueUrl
    })
    await this.sqs.send(
      new SetQueueAttributesCommand({
        QueueUrl: this.names.queueUrl,
        Attributes: { Policy: resources.queuePolicy! }
      })
    )
    await this.syncQueueAttributes(this.names.queueUrl, serviceQueue.attributes)
  }

  /**
   * Creates the SNS topic of a message, unless this has created or provisioned it before
   * @param messageName the `$name` of the message
   */
  async createTopicOnce(messageName: string): Promise<void> {
    if (!this.registeredMessages[messageName]) {
      const snsTopicName = this.names.topicName(messageName)
      const snsTopicArn = this.names.topicArn(snsTopicName)
      await this.createSnsTopic(snsTopicName)
      this.registeredMessages[messageName] = snsTopicArn
    }
  }

  /**
   * Creates an SQS queue, or leaves it as it is if it exists
   */
  private async createSqsQueue(
    queueName: string,
    queueAttributes: Record<string, string>
  ): Promise<void> {
    this.logger.info('Creating sqs queue', { queueName, queueAttributes })

    try {
      await this.sqs.send(
        new CreateQueueCommand({
          QueueName: queueName,
          Attributes: queueAttributes
        })
      )
    } catch (err) {
      const error = err as { code?: string; Error?: { Code: string } }
      const code = error.code ?? error.Error?.Code
      if (code === 'QueueAlreadyExists') {
        this.logger.trace('Queue already exists', { queueName })
      } else {
        const endpoint = await this.sqs.config.endpoint?.()
        this.logger.error('SQS queue could not be created', {
          queueName,
          endpoint,
          error: serializeError(err)
        })
        throw err
      }
    }
  }

  /**
   * Creates an SNS topic. `CreateTopic` is idempotent, so an existing topic is left as it is.
   * @param topicName Name of the topic to create
   * @returns Target topic arn
   */
  private async createSnsTopic(topicName: string): Promise<string> {
    this.logger.debug("Creating SNS topic if it doesn't exist", {
      topicName
    })
    const result = await this.sns.send(
      new CreateTopicCommand({ Name: topicName })
    )
    return result.TopicArn!
  }

  /**
   * Subscribes a queue to a topic. `Subscribe` is idempotent, so an existing subscription is left as it is.
   */
  private async subscribeToTopic(
    queueArn: string,
    topicArn: string
  ): Promise<void> {
    this.logger.info('Subscribing sqs queue to sns topic', {
      serviceQueueArn: queueArn,
      topicArn
    })
    await this.sns.send(
      new SubscribeCommand({
        TopicArn: topicArn,
        Protocol: 'sqs',
        Endpoint: queueArn
      })
    )
  }

  /**
   * Sets the attributes of a queue that differ from those given. Each is read first, so a queue that's already in
   * step isn't updated.
   */
  private async syncQueueAttributes(
    queueUrl: string,
    attributes: Record<string, string>
  ): Promise<void> {
    // Check equality first to avoid potential API rate limit
    const existing = await this.sqs.send(
      new GetQueueAttributesCommand({
        QueueUrl: queueUrl,
        AttributeNames: Object.keys(attributes) as QueueAttributeName[]
      })
    )

    const changedAttributes = Object.fromEntries(
      Object.entries(attributes).filter(
        ([name, value]) =>
          !queueAttributeValuesMatch(
            value,
            existing.Attributes?.[name as QueueAttributeName]
          )
      )
    )

    if (Object.keys(changedAttributes).length === 0) {
      this.logger.debug('Queue attributes are already in sync', {
        queueUrl,
        attributes
      })
      return
    }

    this.logger.info('Updating queue attributes', {
      queueUrl,
      changedAttributes
    })
    await this.sqs.send(
      new SetQueueAttributesCommand({
        QueueUrl: queueUrl,
        Attributes: changedAttributes
      })
    )
  }

  /**
   * Checks a queue exists with `GetQueueUrl`
   * @returns false if SQS reports that it doesn't
   */
  private async queueExists(queueArn: string): Promise<boolean> {
    const { accountId, resource } = parse(queueArn)
    try {
      await this.sqs.send(
        new GetQueueUrlCommand({
          QueueName: resource,
          QueueOwnerAWSAccountId: accountId
        })
      )
      return true
    } catch (error) {
      if (isQueueMissing(error)) {
        return false
      }
      throw error
    }
  }

  /**
   * Reads what the service queue does with a message that's received, in one `GetQueueAttributes`
   */
  async readQueueSettings(abortSignal?: AbortSignal): Promise<QueueSettings> {
    const { Attributes } = await this.sqs.send(
      new GetQueueAttributesCommand({
        QueueUrl: this.names.queueUrl,
        AttributeNames: ['VisibilityTimeout', 'RedrivePolicy']
      }),
      { abortSignal }
    )
    return {
      visibilityTimeout: Number(Attributes!.VisibilityTimeout) * 1000,
      hasRedrivePolicy: !!Attributes!.RedrivePolicy
    }
  }

  /**
   * Checks the service queue has an access policy with `GetQueueAttributes`
   */
  private async queueHasPolicy(queueUrl: string): Promise<boolean> {
    const { Attributes } = await this.sqs.send(
      new GetQueueAttributesCommand({
        QueueUrl: queueUrl,
        AttributeNames: ['Policy']
      })
    )
    return !!Attributes?.Policy
  }
}

/**
 * Compares a queue attribute value with the one SQS reports. JSON attributes such as
 * `RedrivePolicy` are compared by their entries, because SQS doesn't preserve key order
 * and may return numbers as strings.
 * @param expected The value from the transport configuration
 * @param actual The value reported by SQS, if any
 * @returns true if both describe the same setting
 */
const queueAttributeValuesMatch = (
  expected: string,
  actual: string | undefined
): boolean => {
  if (actual === undefined) {
    return false
  }
  if (expected === actual) {
    return true
  }

  const expectedObject = parseJsonObject(expected)
  const actualObject = parseJsonObject(actual)
  if (!expectedObject || !actualObject) {
    return false
  }

  const expectedKeys = Object.keys(expectedObject)
  return (
    expectedKeys.length === Object.keys(actualObject).length &&
    expectedKeys.every(
      key => String(expectedObject[key]) === String(actualObject[key])
    )
  )
}

const parseJsonObject = (
  value: string
): Record<string, unknown> | undefined => {
  try {
    const parsed = JSON.parse(value)
    return typeof parsed === 'object' && parsed !== null ? parsed : undefined
  } catch {
    return undefined
  }
}
