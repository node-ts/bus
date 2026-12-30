import { TransportConfiguration } from '@node-ts/bus-core'
import {
  resolveTopicArn as defaultResolveTopicArn,
  resolveTopicName as defaultResolveTopicName
} from './queue-resolvers'

/**
 * The settings of an `SqsTransport`: the account, region and queue it uses, and how it receives messages
 */
export interface SqsTransportConfiguration extends Omit<
  TransportConfiguration,
  'queueName'
> {
  /**
   * The AWS Account Id of the account where the queues and topics are. Ignored when `queueArn` is given.
   */
  awsAccountId?: string | undefined

  /**
   * The AWS region of the queues and topics. Ignored when `queueArn` is given.
   */
  awsRegion?: string | undefined

  /**
   * The name of the dead letter queue to fail messages to. Ignored when `deadLetterQueueArn` is given.
   * @default dlq
   * @example order-booking-service-dlq
   */
  deadLetterQueueName?: string | undefined

  /**
   * An optional AWS ARN of the dead letter queue to fail messages to
   * @default undefined
   */
  deadLetterQueueArn?: string | undefined

  /**
   * The number of seconds to retain messages in the dead letter queue
   * @default 1209600 (14 days)
   */
  messageRetentionPeriod?: number | undefined

  /**
   * The AWS ARN for the target SQS Queue. Its account, region and name are used instead of `awsAccountId`, `awsRegion`
   * and `queueName`.
   */
  queueArn?: string | undefined

  /**
   * The name of the queue that receives incoming messages
   * @example order-booking-service
   */
  queueName?: string | undefined

  /**
   * The access policy `provision()` sets on the service queue. It's never set at runtime.
   * By default a generic policy will be added that grants send permissions to SNS
   * topics within the same AWS account. This can be further restricted or relaxed by
   * providing a custom policy.
   * @example
   * {
   *   "Version": "2012-10-17",
   *   "Statement": [
   *     {
   *       "Principal": "*",
   *       "Effect": "Allow",
   *       "Action": [
   *         "sqs:SendMessage"
   *       ],
   *       "Resource": [
   *         "arn:aws:sqs:us-west-2:12345678:production-*"
   *       ],
   *       "Condition": {
   *         "ArnLike": {
   *           "aws:SourceArn": "arn:aws:sns:us-west-2:12345678:production-*"
   *         }
   *       }
   *     }
   *   ]
   * }
   */
  queuePolicy?: string | undefined

  /**
   * Whether `initialize()` also checks that the service queue has an access policy, with `GetQueueAttributes`. SNS
   * can only deliver to a queue whose policy allows it, and a queue without one receives nothing, without any
   * error, so turn this on when the queue is created by other tooling. The service then needs
   * `sqs:GetQueueAttributes` on its queues.
   * @default false
   */
  verifyQueuePolicy?: boolean | undefined

  /**
   * The visibility timeout for the queue, in seconds. Valid values: An integer from 0 to 43,200 (12 hours). The bus renews
   * it while a message is handled, so it needn't be longer than your handlers take, except with a `Receiver`. For handlers
   * that take over 5 minutes, raise `withMaxLeaseRenewal()`.
   * @default 30
   */
  visibilityTimeout?: number | undefined

  /**
   * The number of times a message is received from the service queue before SQS moves it to the dead letter queue
   * itself. The bus' recoverability policy decides when a failed message is dead-lettered, so this is only a backstop
   * for messages that crash the process before the bus can settle them, which reach the dead letter queue without
   * failure metadata. Keep it above the policy's `maxAttempts`, or SQS dead-letters messages before the bus does.
   * @default 15
   */
  maxReceiveCount?: number | undefined

  /**
   * The most bytes a message sent or published can have: its body, and the name, type and value of each of its
   * attributes. A larger one is refused with `MessageNotSendable` when it's sent. It's what SNS accepts by default, so
   * set it if you've raised the `MaximumMessageSize` of every topic the service sends to, which can be up to 1 MiB
   * (1,048,576). Give services that share a persistence the same value. Replies don't go through SNS, so they can
   * always have 1 MiB.
   * @default 262144 (256 KiB)
   */
  maxMessageSize?: number | undefined

  /**
   * The wait time on sqs.receiveMessage, setting it to 0 will essentially turn it to short polling.
   *
   * It also has a impact on shutdown duration because sqs,receiveMessage is a non interruptible action.
   *
   * @default 10
   */
  waitTimeSeconds?: number | undefined

  /**
   * A resolver function that maps a message name to an SNS topic.
   * @param messageName Name of the message to map
   * @returns An SNS topic name where messages of @param messageName are sent. Must be compatible with SNS topic naming
   * @example
   *  resolveTopicName (messageName: string) => `production-${messageName}`
   */
  resolveTopicName?: typeof defaultResolveTopicName | undefined

  /**
   * A resolver function that maps an SNS topic name to an SNS topic arn
   * @returns An SNS topic url where messages are sent
   * @example
   *  resolveTopicArn (awsAccountId: string, awsRegion: string, topicName: string) =>
   *   `arn:aws:sns:${awsRegion}:${awsAccountId}:${topicName}`
   */
  resolveTopicArn?: typeof defaultResolveTopicArn | undefined
}
