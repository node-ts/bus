import { parse } from '@aws-sdk/util-arn-parser'
import {
  resolveTopicArn as defaultResolveTopicArn,
  resolveTopicName as defaultResolveTopicName,
  normalizeMessageName,
  resolveDeadLetterQueueName,
  resolveQueueArn,
  resolveQueueUrl
} from './queue-resolvers'
import { SqsTransportConfiguration } from './sqs-transport-configuration'

// Not imported, since that compiles to a require(), which esbuild can't bundle for an ES module Lambda function
const { AssertionError } = process.getBuiltinModule('node:assert')

/**
 * The names, ARNs and URLs of the transport's queues and topics. None are set until `resolve()` has run, and those of
 * the queues never are for a transport that only sends.
 */
export class SqsResourceNames {
  queueName: string
  queueArn: string
  queueUrl: string
  deadLetterQueueName: string
  deadLetterQueueArn: string
  deadLetterQueueUrl: string
  private resolveTopicName: typeof defaultResolveTopicName
  private resolveTopicArn: typeof defaultResolveTopicArn

  constructor(private readonly configuration: SqsTransportConfiguration) {}

  /**
   * Resolves the names from the configuration. The account, region and name in a `queueArn` are written back to the
   * configuration, where the transport reads its own account and region from. They replace any others given there, also
   * for a transport that only sends, so that every service with the same configuration uses the same topics.
   * @param sendOnly whether the transport only sends, so it has no queues
   * @throws AssertionError if a transport that receives has neither `queueArn`, nor `awsAccountId`, `awsRegion` and
   * `queueName`
   */
  resolve(sendOnly: boolean): void {
    this.resolveTopicName =
      this.configuration.resolveTopicName ?? defaultResolveTopicName
    this.resolveTopicArn =
      this.configuration.resolveTopicArn ?? defaultResolveTopicArn

    if (this.configuration.queueArn) {
      const { accountId, region, resource } = parse(this.configuration.queueArn)
      this.configuration.awsAccountId = accountId
      this.configuration.awsRegion = region
      this.configuration.queueName = resource
    }

    if (!sendOnly) {
      if (
        !this.configuration.queueArn &&
        !(
          this.configuration.awsAccountId &&
          this.configuration.awsRegion &&
          this.configuration.queueName
        )
      ) {
        throw new AssertionError({
          message:
            'SqsTransportConfiguration requires one of: awsAccountId and awsRegion and queueName, or queueArn'
        })
      }

      this.queueArn =
        this.configuration.queueArn ||
        resolveQueueArn(
          this.configuration.awsAccountId!,
          this.configuration.awsRegion!,
          this.configuration.queueName!
        )

      this.queueName = this.configuration.queueName!
      this.queueUrl = resolveQueueUrl(this.configuration, this.queueName)

      if (this.configuration.deadLetterQueueArn) {
        const { resource } = parse(this.configuration.deadLetterQueueArn)
        this.deadLetterQueueArn = this.configuration.deadLetterQueueArn
        this.deadLetterQueueName = resource
      } else {
        this.deadLetterQueueName = this.configuration.deadLetterQueueName
          ? normalizeMessageName(this.configuration.deadLetterQueueName)
          : resolveDeadLetterQueueName()

        this.deadLetterQueueArn = resolveQueueArn(
          this.configuration.awsAccountId!,
          this.configuration.awsRegion!,
          this.deadLetterQueueName
        )
      }

      this.deadLetterQueueUrl = resolveQueueUrl(
        this.configuration,
        this.deadLetterQueueName
      )
    }

    if (!(this.configuration.awsAccountId && this.configuration.awsRegion)) {
      throw new Error(
        `SqsTransportConfiguration must provide awsAccountId and awsRegion`
      )
    }
  }

  /**
   * The name of the topic a message is sent to
   */
  topicName(messageName: string): string {
    return this.resolveTopicName(messageName)
  }

  /**
   * The ARN of a topic in the transport's account and region
   */
  topicArn(topicName: string): string {
    return this.resolveTopicArn(
      this.configuration.awsAccountId!,
      this.configuration.awsRegion!,
      topicName
    )
  }
}
