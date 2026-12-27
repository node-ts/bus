import { AssertionError } from 'assert'

import {
  CreateTopicCommand,
  GetSubscriptionAttributesCommand,
  ListSubscriptionsByTopicCommand,
  ListSubscriptionsByTopicResponse,
  ListSubscriptionsCommand,
  ListSubscriptionsResponse,
  MessageAttributeValue,
  PublishCommand,
  SNSClient,
  SubscribeCommand,
  Subscription,
  UnsubscribeCommand
} from '@aws-sdk/client-sns'
import {
  ChangeMessageVisibilityCommand,
  CreateQueueCommand,
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  QueueAttributeName,
  QueueDoesNotExist,
  ReceiveMessageCommand,
  SendMessageCommand,
  SendMessageCommandInput,
  SetQueueAttributesCommand,
  SQSClient,
  Message as SQSMessage
} from '@aws-sdk/client-sqs'
import { parse } from '@aws-sdk/util-arn-parser'
import {
  CoreDependencies,
  createMessageFailure,
  EndpointNotFound,
  FAILURE_HEADER,
  JsonValue,
  Logger,
  MessageFailure,
  ProvisionedResource,
  ProvisioningPlan,
  PruneResourcesMissing,
  PruningPlan,
  ResourcesNotProvisioned,
  ReturnAddressInvalid,
  serializeError,
  toFailureHeader,
  Transport,
  TransportHeaderReserved,
  TransportHeaders,
  TransportInitializationOptions,
  TransportMessage,
  TransportOutgoingMessage,
  TransportProvisionOptions,
  TransportPruneOptions,
  TransportSendOptions
} from '@node-ts/bus-core'
import {
  Command,
  Event,
  Message,
  MessageAttributeMap,
  MessageAttributes
} from '@node-ts/bus-messages'
import {
  assertPublishable,
  assertReplySendable,
  DEFAULT_MAX_MESSAGE_SIZE,
  isRefusedBySns,
  toNotSendable
} from './assert-sendable'
import { SnsEnvelopeMissing } from './error'
import { generatePolicy } from './generate-policy'
import { parseQueueAddress, QueueAddress } from './queue-address'
import {
  resolveTopicArn as defaultResolveTopicArn,
  resolveTopicName as defaultResolveTopicName,
  normalizeMessageName,
  resolveDeadLetterQueueName,
  resolveQueueArn,
  resolveQueueUrl
} from './queue-resolvers'
import { SqsTransportConfiguration } from './sqs-transport-configuration'

export type SnsMessageAttributeMap = Record<string, MessageAttributeValue>

/**
 * The largest visibility timeout SQS accepts. Retry delays above this are capped to it.
 */
export const MAX_SQS_VISIBILITY_TIMEOUT_SECONDS: Seconds = 43200
const DEFAULT_MESSAGE_RETENTION: Seconds = 1209600

const DEFAULT_VISIBILITY_TIMEOUT = 30
/**
 * Higher than the default recoverability policy's 10 attempts, so the redrive policy only moves messages that crash
 * the process before the bus can settle them
 */
const DEFAULT_MAX_RECEIVE_COUNT = 15
const MILLISECONDS_IN_SECONDS = 1000
const DEFAULT_WAIT_TIME_SECONDS = 10
/**
 * How to fix a return address the transport doesn't send to
 */
const RETURN_ADDRESS_HELP =
  "The return address must be the name of a standard SQS queue, or its URL, such as https://sqs.us-east-1.amazonaws.com/123456789012/orders-service. Check the replyTo set by the sender, which is on the message being replied to. A URL on another host, such as LocalStack, is only accepted when this transport's SQSClient sends its requests there: set endpoint on the client, or useQueueUrlAsEndpoint: false to use AWS_ENDPOINT_URL."
/**
 * What the name and URL of every FIFO queue end with
 */
const FIFO_SUFFIX = '.fifo'
type Seconds = number
type Milliseconds = number

interface MessageRegistry {
  [key: string]: string
}

interface SqsTopic {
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
interface SqsResources {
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
}

/**
 * The most SNS and SQS calls `initialize()` makes at once when it checks resources exist, and `prune()` when it
 * unsubscribes, to stay clear of throttling
 */
const VERIFY_CONCURRENCY = 10

/**
 * The most clients for other regions kept between replies. The sender of a request chooses the region of its return
 * address, so without a limit made-up regions would add clients until the transport is disposed.
 */
const MAX_REGIONAL_CLIENTS = 10

/**
 * A client for another region, and how many requests it's sending
 */
interface RegionalClient {
  client: SQSClient
  requestsInFlight: number
}

/**
 * Maps items with an async function, running at most `concurrency` at once, keeping their order. On the first
 * failure no more items are started, and it rejects with that error once those already running have settled.
 */
const mapWithConcurrency = async <TItem, TResult>(
  items: TItem[],
  concurrency: number,
  map: (item: TItem) => Promise<TResult>
): Promise<TResult[]> => {
  let failure: { error: unknown } | undefined
  const settled = await settleWithConcurrency(
    items,
    concurrency,
    async item => {
      try {
        return await map(item)
      } catch (error) {
        failure ??= { error }
        throw error
      }
    },
    () => !!failure
  )
  if (failure) {
    throw failure.error
  }
  return settled.map(
    result => (result as PromiseFulfilledResult<TResult>).value
  )
}

/**
 * Maps items with an async function, running at most `concurrency` at once, and settles every one, keeping their
 * order. Items aren't started once `stop` returns true.
 */
const settleWithConcurrency = async <TItem, TResult>(
  items: TItem[],
  concurrency: number,
  map: (item: TItem) => Promise<TResult>,
  stop: () => boolean = () => false
): Promise<PromiseSettledResult<TResult>[]> => {
  const results: PromiseSettledResult<TResult>[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length && !stop()) {
      const index = next++
      try {
        results[index] = { status: 'fulfilled', value: await map(items[index]) }
      } catch (reason) {
        results[index] = { status: 'rejected', reason }
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, worker)
  )
  return results
}

/**
 * The subscription attributes that `provision()` never sets, so a subscription with any of them was made or changed
 * by something other than the bus, and pruning leaves it
 */
const HAND_MADE_SUBSCRIPTION_ATTRIBUTES = [
  'FilterPolicy',
  'RedrivePolicy',
  'SubscriptionRoleArn'
]

/**
 * Why a subscription isn't shaped like those `provision()` makes, if it isn't. One whose attributes SNS left out of
 * its response can't be told to be the bus' own, so it isn't taken for one.
 */
const describeHandMadeSubscription = (
  attributes: Record<string, string> | undefined
): string | undefined => {
  if (!attributes) {
    return 'unknown attributes'
  }
  if (attributes.RawMessageDelivery?.toLowerCase() === 'true') {
    return 'RawMessageDelivery'
  }
  return HAND_MADE_SUBSCRIPTION_ATTRIBUTES.find(
    name => !!attributes[name]?.trim()
  )
}

/**
 * What checking a subscription found
 */
enum SubscriptionCheck {
  Exists = 'exists',
  TopicMissing = 'topic-missing',
  SubscriptionMissing = 'subscription-missing',
  /**
   * The transport isn't allowed to read the topic's subscriptions, such as a topic in another account
   */
  Unknown = 'unknown'
}

/**
 * This is the actual message attribute structure returned by SQS. It doesn't exist in the aws-sdk
 */
export interface SqsMessageAttributes {
  [key: string]: { Type: string; Value: string }
}

/**
 * The shape of an SNS message has when it's in the body of an SQS message that spawned from that subscription
 */
export interface SQSMessageBody {
  /**
   * `Notification` for a message published to SNS, or sent straight to a queue by `sendToAddress`
   */
  Type?: string
  /**
   * The `$name` of the message
   */
  Subject?: string
  Message: string
  MessageAttributes: SqsMessageAttributes
}

export class SqsTransport implements Transport<SQSMessage> {
  /**
   * A registry that tracks what messages have been sent. Sending a message first asserts that the target SNS queue
   * exists, so to avoid doing this each time assertion that the topic is created will only happen once per message.
   */
  private registeredMessages: MessageRegistry = {}

  private coreDependencies: CoreDependencies
  private logger: Logger
  queueUrl: string
  private queueArn: string
  private deadLetterQueueName: string
  deadLetterQueueUrl: string
  private deadLetterQueueArn: string
  private readonly sqs: SQSClient
  private readonly sns: SNSClient
  /**
   * Whether the bus provisioned at startup, so topics of messages that weren't provisioned are created as they're
   * sent
   */
  private autoProvision = false
  /**
   * Clients for the regions of queues this transport has sent replies to, other than its own client's region, with
   * the one used longest ago first
   */
  private readonly regionalClients = new Map<string, RegionalClient>()
  /**
   * The endpoint the transport's client sends requests for a queue to, instead of AWS. `url` is `undefined` if it has
   * none, and all of it until `loadClientEndpoint` has run.
   */
  private clientEndpoint: { url: URL | undefined } | undefined

  private resolveTopicName: typeof defaultResolveTopicName
  private resolveTopicArn: typeof defaultResolveTopicArn

  /**
   * An AWS SQS Transport adapter for @node-ts/bus
   * @param sqsConfiguration Settings to use when resolving queues and topics
   * @param sqs A preconfigured SQS service to use instead of the default. Unless it sets `endpoint` or
   * `useQueueUrlAsEndpoint: false`, the SDK sends requests for a queue to AWS even when `AWS_ENDPOINT_URL` is set.
   * @param sns A preconfigured SNS service to use instead of the default
   */
  constructor(
    private readonly sqsConfiguration: SqsTransportConfiguration,
    sqs?: SQSClient,
    sns?: SNSClient
  ) {
    this.sqs =
      sqs ||
      new SQSClient({
        region: sqsConfiguration.awsRegion,
        // The transport builds AWS queue URLs itself. By default the SDK sends requests to the URL's host, even when
        // the environment sets another endpoint, such as LocalStack or a VPC endpoint.
        useQueueUrlAsEndpoint: false
      })
    this.sns = sns || new SNSClient({ region: sqsConfiguration.awsRegion })
  }

  /**
   * The name of the service queue: `queueName`, or the queue name from `queueArn`. It's empty for a send-only
   * transport configured without either.
   */
  get endpointName(): string {
    const { queueName, queueArn } = this.sqsConfiguration
    return queueName ?? (queueArn ? parse(queueArn).resource : '')
  }

  /**
   * The URL of the service queue, which the bus stamps on the messages it sends as their return address, so a
   * replier in any account or region sends replies to it as it is. It's resolved from `queueArn`, or from
   * `awsAccountId`, `awsRegion` and `queueName`, and is `undefined` without them.
   * @example https://sqs.us-east-1.amazonaws.com/123456789012/order-booking-service
   */
  get returnAddress(): string | undefined {
    const { queueArn, awsAccountId, awsRegion, queueName } =
      this.sqsConfiguration
    if (queueArn) {
      const { accountId, region, resource } = parse(queueArn)
      return resolveQueueUrl(
        { awsAccountId: accountId, awsRegion: region },
        resource
      )
    }
    if (awsAccountId && awsRegion && queueName) {
      return resolveQueueUrl(this.sqsConfiguration, queueName)
    }
    return undefined
  }

  /**
   * Destroys the clients the transport created to send replies to queues in other regions
   */
  async dispose(): Promise<void> {
    this.regionalClients.forEach(({ client }) => client.destroy())
    this.regionalClients.clear()
  }

  prepare(coreDependencies: CoreDependencies): void {
    this.coreDependencies = coreDependencies
    this.logger = coreDependencies.loggerFactory(
      '@node-ts/bus-sqs:sqs-transport'
    )
  }

  /**
   * Checks SNS accepts a message sent or published, or SQS a reply, before the bus buffers, stores or sends it
   * @param outgoing the message that will be sent, with its attributes and headers
   * @throws TransportHeaderReserved if a header is named `correlationId`, `messageId`, `sentAt`, `replyTo` or `bus-failure`, or starts with
   * `attributes.` or `stickyAttributes.`
   * @throws MessageNotSendable if the name of an attribute isn't one SNS allows, its value is empty, a number that
   * isn't finite or has a character over #xFFFF, or the message is over `maxMessageSize`. For a reply, if it has a
   * character SQS doesn't allow or is over 1 MiB.
   */
  assertSendable({
    message,
    attributes,
    headers,
    destination
  }: TransportOutgoingMessage): void {
    const attributeMap = toAttributeMap(attributes, headers)
    if (destination === undefined) {
      this.toPublishedBody(message, attributeMap)
    } else {
      this.toReplyBody(message, attributeMap)
    }
  }

  /**
   * Publishes an event to its SNS topic
   * @param event the event to publish
   * @param messageAttributes the attributes to publish it with, as `attributes.<key>`, `stickyAttributes.<key>` and
   * `correlationId` SNS message attributes
   * @param sendOptions native headers from outgoing middleware, each written as an SNS message attribute under its
   * own name. They're carried in the SNS envelope, so SQS's limit of 100 message attributes, which only applies with
   * SNS raw message delivery, doesn't apply.
   * @throws TransportHeaderReserved if a header is named `correlationId`, `messageId`, `sentAt`, `replyTo` or `bus-failure`, or starts with
   * `attributes.` or `stickyAttributes.`
   * @throws MessageNotSendable if SNS would refuse the event, however often it's sent (see `assertSendable`)
   */
  async publish<EventType extends Event>(
    event: EventType,
    messageAttributes?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void> {
    await this.publishMessage(event, messageAttributes, sendOptions)
  }

  /**
   * Sends a command to its SNS topic
   * @param command the command to send
   * @param messageAttributes the attributes to send it with, as `attributes.<key>`, `stickyAttributes.<key>` and
   * `correlationId` SNS message attributes
   * @param sendOptions native headers from outgoing middleware, each written as an SNS message attribute under its
   * own name. They're carried in the SNS envelope, so SQS's limit of 100 message attributes, which only applies with
   * SNS raw message delivery, doesn't apply.
   * @throws TransportHeaderReserved if a header is named `correlationId`, `messageId`, `sentAt`, `replyTo` or `bus-failure`, or starts with
   * `attributes.` or `stickyAttributes.`
   * @throws MessageNotSendable if SNS would refuse the command, however often it's sent (see `assertSendable`)
   */
  async send<CommandType extends Command>(
    command: CommandType,
    messageAttributes?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void> {
    await this.publishMessage(command, messageAttributes, sendOptions)
  }

  /**
   * Sends a message straight to the SQS queue at a return address, without publishing it to its SNS topic, so it
   * isn't delivered through a subscription and only that queue receives it. The bus calls it for `ctx.reply()`. The
   * body is the same SNS envelope a subscribed queue receives, so `readNextMessage` and bus-sqs-lambda read it like
   * any other message. The sender needs `sqs:SendMessage` on the queue.
   *
   * The address is checked as `resolveReturnAddress` does, before any request. The request goes to the endpoint of the
   * transport's client, or the public one of the queue's region, and never to the host of the address.
   * @param address the queue URL, which is the `returnAddress` of the transport that reads it. A bare queue name,
   * such as one set by a sender that isn't on @node-ts/bus, is resolved in this transport's account and region.
   * @param message the command or event to send
   * @param messageAttributes the attributes to send it with, as for `send`
   * @param sendOptions native headers from outgoing middleware, written as for `send`
   * @throws TransportHeaderReserved if a header has a name the transport writes message attributes under
   * @throws EndpointNotFound if SQS reports that the queue doesn't exist
   * @throws ReturnAddressInvalid if the address isn't the name or URL of a standard SQS queue
   * @throws MessageNotSendable if SQS would refuse the message, however often it's sent (see `assertSendable`)
   */
  async sendToAddress(
    address: string,
    message: Message,
    messageAttributes: MessageAttributes = {
      attributes: {},
      stickyAttributes: {}
    },
    sendOptions: TransportSendOptions = {}
  ): Promise<void> {
    // A transport that only sends, such as a scheduler's, didn't load it when it was initialized
    await this.loadClientEndpoint()
    const { queueUrl, region } = this.parseReturnAddress(address)
    const command = new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageBody: this.toReplyBody(
        message,
        toAttributeMap(messageAttributes, sendOptions.headers)
      )
    })
    this.logger.debug('Sending message straight to sqs queue', { command })
    try {
      await this.sendToRegion(region, command)
    } catch (error) {
      if (isQueueMissing(error)) {
        throw new EndpointNotFound(queueUrl, 'SqsTransport', error)
      }
      if (isMessageInvalid(error)) {
        throw toNotSendable(message.$name, 'SQS', error)
      }
      throw error
    }
  }

  /**
   * Serializes a message to publish to SNS
   * @throws MessageNotSendable if SNS would refuse it with its attributes
   */
  private toPublishedBody(
    message: Message,
    attributeMap: SnsMessageAttributeMap
  ): string {
    const body = this.coreDependencies.messageSerializer.serialize(message)
    assertPublishable(
      message.$name,
      body,
      attributeMap,
      this.sqsConfiguration.maxMessageSize ?? DEFAULT_MAX_MESSAGE_SIZE
    )
    return body
  }

  /**
   * Writes a reply and its attributes as the SNS envelope that a subscribed queue would receive
   * @throws MessageNotSendable if SQS would refuse it
   */
  private toReplyBody(
    message: Message,
    attributeMap: SnsMessageAttributeMap
  ): string {
    const envelope: SQSMessageBody = {
      Type: 'Notification',
      Subject: message.$name,
      Message: this.coreDependencies.messageSerializer.serialize(message),
      MessageAttributes: toEnvelopeAttributes(attributeMap)
    }
    const body = JSON.stringify(envelope)
    assertReplySendable(message.$name, body, envelope.Message, attributeMap)
    return body
  }

  /**
   * Checks the return address of a message being replied to, which its sender chose, and rebuilds it. It accepts the
   * name of a standard queue, which is in this transport's account and region, a queue URL on any host AWS serves SQS
   * from, and one on the endpoint the transport's client sends its requests to, such as LocalStack. It takes only the
   * region, account and queue name from the address.
   * @param address the return address (`replyTo` attribute) of the message being replied to
   * @returns the URL of the queue on the public SQS endpoint of its region
   * @throws ReturnAddressInvalid if the address is anything else, such as a URL on another host
   * @example
   * transport.resolveReturnAddress('orders-service')
   * // https://sqs.us-east-1.amazonaws.com/123456789012/orders-service
   */
  resolveReturnAddress(address: string): string {
    return this.parseReturnAddress(address).queueUrl
  }

  /**
   * @throws ReturnAddressInvalid if the address isn't of a standard SQS queue. It's left out of the error and the
   * logs, since its sender controls it and it may contain credentials.
   */
  private parseReturnAddress(address: string): QueueAddress {
    const queueAddress = parseQueueAddress(
      address,
      this.sqsConfiguration,
      this.clientEndpoint?.url
    )
    if (!queueAddress) {
      throw new ReturnAddressInvalid('SqsTransport', RETURN_ADDRESS_HELP)
    }
    return queueAddress
  }

  /**
   * Finds the endpoint the transport's client sends requests for a queue to, unless that's already done, so that
   * `resolveReturnAddress`, which can't wait for it, accepts queue URLs on it
   */
  private async loadClientEndpoint(): Promise<void> {
    this.clientEndpoint ??= { url: await this.readClientEndpoint() }
  }

  /**
   * Reads the endpoint from the client's configuration. An endpoint in the environment only counts when the client
   * uses it for requests with a queue URL, which it doesn't by default.
   * @returns the scheme, host and port of the endpoint, or `undefined` if the client sends requests to AWS
   */
  private async readClientEndpoint(): Promise<URL | undefined> {
    // A mocked client may have no config
    const config = this.sqs.config as SQSClient['config'] | undefined
    if (config?.isCustomEndpoint) {
      const endpoint = await config.endpoint?.()
      if (!endpoint) {
        return undefined
      }
      const { protocol, hostname, port } = endpoint
      return new URL(`${protocol}//${hostname}${port ? `:${port}` : ''}`)
    }
    if (
      config?.useQueueUrlAsEndpoint === false &&
      !config.ignoreConfiguredEndpointUrls
    ) {
      // From AWS_ENDPOINT_URL_SQS, AWS_ENDPOINT_URL or the profile. The SDK never puts it in `endpoint`.
      const configured = await config.serviceConfiguredEndpoint?.()
      return configured ? new URL(configured) : undefined
    }
    return undefined
  }

  /**
   * The region the transport's own client signs requests for
   */
  private async clientRegion(): Promise<string | undefined> {
    // A mocked client may have no config
    const config = this.sqs.config as SQSClient['config'] | undefined
    return config ? config.region() : this.sqsConfiguration.awsRegion
  }

  /**
   * Sends a message to a queue with a client for its region, since a client only signs requests for its own. Those
   * for other regions are created once and reused, and the ones used longest ago are destroyed when there are more
   * than `MAX_REGIONAL_CLIENTS`. A client with a custom endpoint, such as LocalStack, sends everything to that
   * endpoint, so it's always used.
   * @param queueRegion the region of the queue to send to
   * @param command the message to send
   */
  private async sendToRegion(
    queueRegion: string,
    command: SendMessageCommand
  ): Promise<void> {
    const config = this.sqs.config as SQSClient['config'] | undefined
    if (
      queueRegion === (await this.clientRegion()) ||
      config?.isCustomEndpoint
    ) {
      await this.sqs.send(command)
      return
    }
    const regionalClient = this.regionalClients.get(queueRegion) ?? {
      client: this.createRegionalClient(queueRegion),
      requestsInFlight: 0
    }
    // Set again, so that it's last, as the one used most recently
    this.regionalClients.delete(queueRegion)
    this.regionalClients.set(queueRegion, regionalClient)
    regionalClient.requestsInFlight++
    try {
      await regionalClient.client.send(command)
    } finally {
      regionalClient.requestsInFlight--
      this.destroyExcessRegionalClients()
    }
  }

  /**
   * Destroys the regional clients used longest ago until there are `MAX_REGIONAL_CLIENTS`. Destroying a client ends
   * its requests, so one that's sending is kept, and there can be more until its requests finish.
   */
  private destroyExcessRegionalClients(): void {
    for (const [region, regionalClient] of this.regionalClients) {
      if (this.regionalClients.size <= MAX_REGIONAL_CLIENTS) {
        return
      }
      if (regionalClient.requestsInFlight === 0) {
        this.regionalClients.delete(region)
        regionalClient.client.destroy()
      }
    }
  }

  /**
   * Creates a client for another region, with the credentials, retry and endpoint settings of the transport's own
   * client
   * @param region the region of the queue to send to
   */
  protected createRegionalClient(region: string): SQSClient {
    const {
      credentials,
      maxAttempts,
      retryMode,
      logger,
      useFipsEndpoint,
      useDualstackEndpoint,
      useQueueUrlAsEndpoint,
      customUserAgent
    } = this.sqs.config
    // The request handler isn't shared, since destroying this client destroys its handler
    return new SQSClient({
      region,
      credentials,
      maxAttempts,
      retryMode,
      logger,
      useFipsEndpoint,
      useDualstackEndpoint,
      useQueueUrlAsEndpoint,
      customUserAgent
    })
  }

  /**
   * Copies a message to the dead letter queue, with its failure metadata in a `bus-failure` SQS message attribute,
   * then deletes it from the service queue
   * @param transportMessage the message to dead-letter
   * @param failure why and where it failed
   */
  async fail(
    transportMessage: TransportMessage<SQSMessage>,
    failure: MessageFailure
  ): Promise<void> {
    /*
      SQS doesn't support forwarding a message to another queue. This approach will copy the message to the dead letter
      queue and then delete it from the source queue. This changes its message id and other attributes such as receive
      counts etc.

      This isn't ideal, but the alternative is to flag the message as failed and visible and then NOOP handle it until
      the redrive policy kicks in. That would need more receives, and the redrive policy can't attach failure metadata.
    */
    await this.deadLetterSqsMessage(transportMessage.raw, failure)
  }

  /**
   * Copies a message to the dead letter queue with its failure metadata, then deletes it from the service queue. The
   * SNS envelope in the body, with the message's attributes and headers, is copied as it is. The metadata is one more
   * SQS message attribute, which can take a message that's close to SQS's limits over them. SQS would then reject the
   * copy on every attempt, so it's sent again without the metadata. The limits aren't checked here, since they've
   * changed before and the maximum size is set on each queue.
   *
   * If the copy can't be sent, the message is kept on the service queue.
   */
  private async deadLetterSqsMessage(
    sqsMessage: SQSMessage,
    failure: MessageFailure
  ): Promise<void> {
    const copy: SendMessageCommandInput = {
      QueueUrl: this.deadLetterQueueUrl,
      MessageBody: sqsMessage.Body!,
      MessageAttributes: sqsMessage.MessageAttributes,
      // Standard queues reject a deduplication id. The message id, unlike the message's own deduplication id, is new
      // each time a message is replayed, so SQS doesn't drop the copy when it's dead-lettered again.
      ...(this.deadLetterQueueUrl.endsWith(FIFO_SUFFIX)
        ? {
            MessageGroupId: sqsMessage.Attributes?.MessageGroupId,
            MessageDeduplicationId: sqsMessage.MessageId
          }
        : {})
    }
    try {
      await this.sqs.send(
        new SendMessageCommand({
          ...copy,
          MessageAttributes: {
            ...copy.MessageAttributes,
            [FAILURE_HEADER]: {
              DataType: 'String',
              StringValue: toFailureHeader(failure)
            }
          }
        })
      )
    } catch (error) {
      if (!isMessageInvalid(error)) {
        throw error
      }
      this.logger.warn(
        'SQS rejected the copy of a message for the dead letter queue, so it will be sent without its failure metadata',
        {
          messageId: sqsMessage.MessageId,
          failure,
          error: serializeError(error)
        }
      )
      // A replayed message still has the metadata of its earlier failure, which would give the wrong reason
      const messageAttributes = { ...copy.MessageAttributes }
      delete messageAttributes[FAILURE_HEADER]
      await this.sqs.send(
        new SendMessageCommand({
          ...copy,
          MessageAttributes: messageAttributes
        })
      )
    }

    await this.deleteSqsMessage(sqsMessage)
  }

  async readNextMessage(): Promise<TransportMessage<SQSMessage> | undefined> {
    const command = new ReceiveMessageCommand({
      QueueUrl: this.queueUrl,
      WaitTimeSeconds:
        this.sqsConfiguration.waitTimeSeconds ?? DEFAULT_WAIT_TIME_SECONDS,
      MaxNumberOfMessages: 1,
      MessageAttributeNames: ['.*'],
      MessageSystemAttributeNames: ['ApproximateReceiveCount', 'MessageGroupId']
    })

    const result = await this.sqs.send(command)

    if (!result.Messages || result.Messages.length === 0) {
      return undefined
    }

    // Only handle the expected number of messages, anything else just return and retry
    if (result.Messages.length > 1) {
      this.logger.error('Received more than the expected number of messages', {
        expected: 1,
        received: result.Messages.length
      })
      await Promise.allSettled(
        result.Messages.map(async message =>
          this.makeMessageVisible(message, 0)
        )
      )
      return undefined
    }

    const sqsMessage = result.Messages[0]
    this.logger.debug('Received message from SQS', { sqsMessage })

    try {
      /*
        When messages are sent via SNS and then published to an SQS, the content that was sent
        by the consumer is wrapped in an SNS envelope. This is accounted for in order to fetch
        the actual consumer domain message.
      */
      const snsMessage = parseSnsEnvelope(sqsMessage.Body)

      const attributes = fromMessageAttributeMap(snsMessage.MessageAttributes)
      this.logger.debug('Received message attributes', {
        transportAttributes: snsMessage.MessageAttributes,
        messageAttributes: attributes
      })

      const domainMessage = this.coreDependencies.messageSerializer.deserialize(
        snsMessage.Message
      )

      return {
        id: sqsMessage.MessageId,
        raw: sqsMessage,
        domainMessage,
        attributes,
        failedAttempts: toFailedAttempts(
          sqsMessage.Attributes?.ApproximateReceiveCount
        )
      }
    } catch (error) {
      // Reading it fails the same way on every delivery, so retrying can't help
      this.logger.warn(
        'Could not read message. It will be sent to the dead letter queue',
        { sqsMessage, error }
      )

      await this.deadLetterSqsMessage(
        sqsMessage,
        createMessageFailure(error, {
          failedAttempts:
            toFailedAttempts(sqsMessage.Attributes?.ApproximateReceiveCount) +
            1,
          endpoint: this.endpointName,
          messageId: undefined
        })
      )
      return undefined
    }
  }

  async deleteMessage(message: TransportMessage<SQSMessage>): Promise<void> {
    await this.deleteSqsMessage(message.raw)
  }

  /**
   * Makes a message visible again after `delay`, by changing its visibility timeout. SQS counts each receive, which
   * is how `failedAttempts` goes up.
   * @param message the message to return
   * @param delay how long until it can be received again, in milliseconds. It's rounded to whole seconds and capped
   * at 12 hours (`MAX_SQS_VISIBILITY_TIMEOUT_SECONDS`).
   */
  async returnMessage(
    message: TransportMessage<SQSMessage>,
    delay: Milliseconds
  ): Promise<void> {
    await this.makeMessageVisible(message.raw, delay)
  }

  /**
   * Resolves the queues and topics from the configuration, and, unless `verifyResources` is off or the transport only
   * sends, checks what it receives through exists, with read-only calls, at most 10 at once: `GetQueueUrl` for the
   * service and dead letter queues, and `ListSubscriptionsByTopic` for each topic it handles, which finds the topic
   * and its subscription to the service queue. With `verifyQueuePolicy`, it also checks the service queue has an
   * access policy. It creates nothing, and doesn't check the topics of messages it only sends: SNS rejects a publish
   * to a topic that doesn't exist.
   *
   * The topics of custom handlers are managed outside the bus, so when it isn't allowed to read their subscriptions,
   * such as for a topic in another account, it logs a warning instead of failing.
   * @param options the messages the bus handles and sends, and whether to check its resources
   * @throws ResourcesNotProvisioned if a queue, topic, subscription or the policy doesn't exist
   */
  async initialize(options: TransportInitializationOptions): Promise<void> {
    this.resolveResourceNames(options.sendOnly)
    this.autoProvision = options.autoProvision
    if (!options.sendOnly) {
      // Before the first message is received, since checking its return address can't wait
      await this.loadClientEndpoint()
    }
    if (!options.verifyResources || options.sendOnly) {
      return
    }

    const resources = this.planResources(options)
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
        const check = await this.checkSubscription(topicArn, queueArn, external)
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
      this.sqsConfiguration.verifyQueuePolicy &&
      !(await this.queueHasPolicy(this.queueUrl))
        ? [`SQS queue policy of ${this.queueArn}`]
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
   * Creates an SNS topic for each message, and unless the transport only sends, the dead letter queue, the service
   * queue with its `VisibilityTimeout` and `RedrivePolicy`, a subscription of the service queue to each topic it
   * handles (including the topics of custom handlers, which it doesn't create), and the queue's access policy (`queuePolicy`, or one that lets any SNS topic in the account send to
   * it). The policy is set each time, and the attributes of an existing queue are updated when they differ.
   *
   * Every call is idempotent. It needs `sqs:CreateQueue`, `sqs:GetQueueAttributes`, `sqs:SetQueueAttributes`,
   * `sns:CreateTopic` and `sns:Subscribe`.
   * @param options the messages the bus handles and sends, and whether it's a dry run
   * @returns the topics, queues, subscriptions and policy, and an IAM policy of the permissions the transport needs
   * at runtime
   */
  async provision(
    options: TransportProvisionOptions
  ): Promise<ProvisioningPlan> {
    this.resolveResourceNames(options.sendOnly)
    const resources = this.planResources(options)
    const plan: ProvisioningPlan = {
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
                name: this.queueArn,
                properties: {
                  policy: JSON.parse(resources.queuePolicy) as JsonValue
                }
              }
            ]
          : [])
      ],
      runtimePermissions: {
        format: 'iam-policy',
        document: this.runtimePolicy(resources)
      }
    }
    if (options.dryRun) {
      return plan
    }

    this.logger.info('Provisioning SQS and SNS resources', {
      resources: plan.resources.length
    })
    await Promise.all(
      resources.topics.map(async ({ topicName }) =>
        this.createSnsTopic(topicName)
      )
    )
    // Publishing these messages doesn't create their topics again when the bus provisions at startup
    for (const messageName of [
      ...options.messageNames,
      ...options.handlerRegistry.getMessageNames()
    ]) {
      this.registeredMessages[messageName] = this.resolveTopicArn(
        this.sqsConfiguration.awsAccountId!,
        this.sqsConfiguration.awsRegion!,
        this.resolveTopicName(messageName)
      )
    }
    if (options.sendOnly) {
      return plan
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
      queue => queue.queueArn === this.queueArn
    )!
    this.logger.info('Setting the access policy of the queue', {
      policy: resources.queuePolicy,
      serviceQueueUrl: this.queueUrl
    })
    await this.sqs.send(
      new SetQueueAttributesCommand({
        QueueUrl: this.queueUrl,
        Attributes: { Policy: resources.queuePolicy! }
      })
    )
    await this.syncQueueAttributes(this.queueUrl, serviceQueue.attributes)
    return plan
  }

  /**
   * Finds the subscriptions of the service queue to topics the bus no longer handles, such as the topic of a message
   * whose handler was removed, or of a custom handler that's gone, and with `apply`, unsubscribes the queue from them.
   * Only subscriptions whose endpoint is this transport's own queue are considered, so other queues' subscriptions to
   * the same topics are left as they are. Topics, queues and the queue policy are never changed or deleted.
   *
   * SNS has no call that lists a queue's subscriptions, so it reads every page of `ListSubscriptions`, which covers
   * the caller's own subscriptions in the SNS client's region. It reads each candidate's attributes, and skips with a
   * warning any that `provision()` wouldn't have made: those with raw message delivery, a filter policy, a redrive
   * policy or a subscription role. A subscription still pending confirmation can't be removed, so it's skipped with a
   * warning too, and so is one to a topic outside the accounts and regions of the bus' own topics, which `provision()`
   * only makes for a custom handler. It needs `sns:ListSubscriptions` on `*`, `sns:GetSubscriptionAttributes` and,
   * with `apply`, `sns:Unsubscribe` on the topics.
   *
   * Nothing is removed or reported when the queue isn't subscribed to a topic in `keep`, or, unless `allowMissing` is
   * set, to one the bus handles. A subscription that can't be checked counts as missing, except to a custom handler's
   * topic outside the accounts and regions of the bus' own topics, which is only warned about.
   *
   * With `only`, it only reports and removes what's in it, matched by `subscriptionArn`. With `apply`, it tries every
   * subscription even when one fails, and returns those that failed in `failed`.
   * @param options the messages the bus handles, whether to remove what's found, and what may be removed
   * @returns the subscriptions the bus no longer needs, and which were removed
   * @throws PruneResourcesMissing if a subscription in `keep` is missing, or one the bus needs is and `allowMissing`
   * isn't set
   */
  async prune(options: TransportPruneOptions): Promise<PruningPlan> {
    const plan: PruningPlan = {
      adapter: 'SqsTransport',
      resources: [],
      removed: [],
      failed: [],
      notFound: []
    }
    // A send-only transport has no queue, so nothing is subscribed to anything
    if (options.sendOnly) {
      return plan
    }
    this.resolveResourceNames(options.sendOnly)
    const { subscriptions, topics } = this.planResources(options)
    const neededTopicArns = new Set(
      subscriptions.map(({ topicArn }) => topicArn)
    )
    const listed = await this.listQueueSubscriptions(this.queueArn)
    const ownLocations = this.ownTopicLocations(topics)
    await this.assertSubscribed(neededTopicArns, options, listed, ownLocations)
    const orphaned = this.withoutForeignTopics(
      listed.filter(
        ({ TopicArn }) =>
          !neededTopicArns.has(TopicArn!) &&
          !options.keep.some(name => isTopicNamed(TopicArn!, name))
      ),
      ownLocations
    )
    const pending = orphaned.filter(
      ({ SubscriptionArn }) => !SubscriptionArn?.startsWith('arn:')
    )
    if (pending.length) {
      this.logger.warn(
        "Skipping subscriptions of the queue that aren't confirmed, since they can't be removed until they are",
        { topicArns: pending.map(({ TopicArn }) => TopicArn) }
      )
    }
    const approvedArns =
      options.only && toApprovedSubscriptionArns(options.only)
    const candidates = orphaned.filter(
      ({ SubscriptionArn }) =>
        SubscriptionArn?.startsWith('arn:') &&
        (!approvedArns || approvedArns.has(SubscriptionArn))
    )
    const removable = await this.withoutHandMadeSubscriptions(candidates)

    plan.resources = removable.map(
      ({ TopicArn, SubscriptionArn }): ProvisionedResource => ({
        type: 'sns-subscription',
        name: `${TopicArn} -> ${this.queueArn}`,
        properties: {
          topicArn: TopicArn!,
          protocol: 'sqs',
          endpoint: this.queueArn,
          subscriptionArn: SubscriptionArn!
        }
      })
    )
    if (options.only) {
      const foundArns = new Set(
        removable.map(({ SubscriptionArn }) => SubscriptionArn)
      )
      plan.notFound = options.only.filter(
        resource =>
          resource.type === 'sns-subscription' &&
          !foundArns.has(resource.properties?.subscriptionArn as string)
      )
      const unapproved = orphaned.length - pending.length - candidates.length
      if (unapproved) {
        this.logger.warn(
          "Leaving subscriptions the bus no longer needs that weren't approved, since they were found after the approved list was made. Prune again to remove them.",
          { queueArn: this.queueArn, subscriptions: unapproved }
        )
      }
    }
    if (!options.apply || !plan.resources.length) {
      return plan
    }

    this.logger.info('Removing subscriptions the bus no longer needs', {
      queueArn: this.queueArn,
      subscriptions: removable.length
    })
    const results = await settleWithConcurrency(
      removable,
      VERIFY_CONCURRENCY,
      async ({ TopicArn, SubscriptionArn }) =>
        this.unsubscribe(TopicArn!, SubscriptionArn!)
    )
    results.forEach((result, index) => {
      const resource = plan.resources[index]
      if (result.status === 'fulfilled') {
        plan.removed.push(resource)
      } else {
        this.logger.error('Unsubscribing sqs queue from sns topic failed', {
          topicArn: resource.properties?.topicArn,
          error: serializeError(result.reason)
        })
        plan.failed.push({ resource, error: result.reason })
      }
    })
    return plan
  }

  /**
   * Checks the queue is subscribed to every topic to keep and, unless `allowMissing` is set, every topic the bus
   * needs, since otherwise the bus may be configured for another environment, whose live subscriptions would look
   * orphaned
   * @param listed the queue's subscriptions that `ListSubscriptions` returned
   * @param ownLocations the accounts and regions of the bus' own topics
   * @throws PruneResourcesMissing if any is missing
   */
  private async assertSubscribed(
    neededTopicArns: Set<string>,
    {
      keep,
      allowMissing
    }: Pick<TransportPruneOptions, 'keep' | 'allowMissing'>,
    listed: Subscription[],
    ownLocations: Set<string>
  ): Promise<void> {
    const describe = (topic: string, note = '') =>
      `SNS subscription ${topic} -> ${this.queueArn}${note}`
    const missing = keep
      .filter(
        name => !listed.some(({ TopicArn }) => isTopicNamed(TopicArn!, name))
      )
      .map(name => describe(name, ' (to keep)'))

    if (!allowMissing) {
      const listedArns = new Set(listed.map(({ TopicArn }) => TopicArn))
      const confirmedArns = new Set(
        listed
          .filter(({ SubscriptionArn }) => SubscriptionArn?.startsWith('arn:'))
          .map(({ TopicArn }) => TopicArn)
      )
      const notes = await mapWithConcurrency(
        [...neededTopicArns].filter(topicArn => !confirmedArns.has(topicArn)),
        VERIFY_CONCURRENCY,
        async topicArn => {
          if (listedArns.has(topicArn)) {
            return describe(topicArn, ' (not confirmed)')
          }
          const isOwnLocation = ownLocations.has(toTopicLocation(topicArn))
          switch (
            await this.checkUnlistedSubscription(topicArn, isOwnLocation)
          ) {
            case SubscriptionCheck.Exists:
              return undefined
            case SubscriptionCheck.Unknown:
              // The live subscription it may stand for is only sure to be left when it's outside the accounts and
              // regions that are pruned
              return isOwnLocation
                ? describe(topicArn, " (couldn't be checked)")
                : undefined
            default:
              return describe(topicArn)
          }
        }
      )
      missing.unshift(...notes.filter(note => note !== undefined))
    }
    if (missing.length) {
      throw new PruneResourcesMissing('SqsTransport', missing)
    }
  }

  /**
   * Checks a subscription that `ListSubscriptions` didn't return. It returns every subscription the account made in
   * the region, so one to a topic of the same account and region doesn't exist. One to another account's topic may
   * have been made by that account, so the topic is asked. A topic in another region can't be asked, since the SNS
   * client may not be in it.
   * @param isOwnLocation whether the topic is in an account and region of the bus' own topics. If it isn't, failing to
   * check it is logged as a warning.
   */
  private async checkUnlistedSubscription(
    topicArn: string,
    isOwnLocation: boolean
  ): Promise<SubscriptionCheck> {
    const { accountId, region } = parse(topicArn)
    const { awsAccountId, awsRegion } = this.sqsConfiguration
    if (region !== awsRegion) {
      if (!isOwnLocation) {
        this.logger.warn(
          "Couldn't check the subscription to a topic in another region than the queue",
          { topicArn, queueArn: this.queueArn }
        )
      }
      return SubscriptionCheck.Unknown
    }
    if (accountId === awsAccountId) {
      return SubscriptionCheck.SubscriptionMissing
    }
    try {
      return await this.checkSubscription(
        topicArn,
        this.queueArn,
        !isOwnLocation
      )
    } catch (error) {
      if (isAccessDenied(error)) {
        return SubscriptionCheck.Unknown
      }
      throw error
    }
  }

  /**
   * The accounts and regions of the bus' own topics. When it has none, it's where they would be.
   */
  private ownTopicLocations(topics: SqsTopic[]): Set<string> {
    const { awsAccountId, awsRegion } = this.sqsConfiguration
    const topicArns = topics.length
      ? topics.map(({ topicArn }) => topicArn)
      : [this.resolveTopicArn(awsAccountId!, awsRegion!, '*')]
    return new Set(topicArns.map(toTopicLocation))
  }

  /**
   * Leaves out, with a warning, the subscriptions to topics outside the accounts and regions of the bus' own topics,
   * since the bus only makes one for a custom handler, and it's more likely to have been made by hand
   */
  private withoutForeignTopics(
    subscriptions: Subscription[],
    ownLocations: Set<string>
  ): Subscription[] {
    const isForeign = ({ TopicArn }: Subscription) =>
      !ownLocations.has(toTopicLocation(TopicArn!))
    const foreign = subscriptions.filter(isForeign)
    if (foreign.length) {
      this.logger.warn(
        "Skipping subscriptions of the queue to topics outside the accounts and regions of the bus' own topics, since they may have been made by hand. Remove any that aren't needed by hand.",
        {
          queueArn: this.queueArn,
          topicArns: foreign.map(({ TopicArn }) => TopicArn)
        }
      )
    }
    return subscriptions.filter(subscription => !isForeign(subscription))
  }

  /**
   * Leaves out the subscriptions `provision()` wouldn't have made, such as one with raw message delivery or a filter
   * policy, with a warning, and those that were removed since they were listed
   */
  private async withoutHandMadeSubscriptions(
    subscriptions: Subscription[]
  ): Promise<Subscription[]> {
    const checks = await mapWithConcurrency(
      subscriptions,
      VERIFY_CONCURRENCY,
      async ({ SubscriptionArn }) => {
        try {
          const response = await this.sns.send(
            new GetSubscriptionAttributesCommand({
              SubscriptionArn
            })
          )
          return {
            exists: true,
            handMadeBy: describeHandMadeSubscription(response.Attributes)
          }
        } catch (error) {
          if (isTopicMissing(error)) {
            return { exists: false, handMadeBy: undefined }
          }
          throw error
        }
      }
    )
    const handMade = subscriptions
      .map((subscription, index) => ({
        topicArn: subscription.TopicArn,
        attribute: checks[index].handMadeBy
      }))
      .filter(({ attribute }) => !!attribute)
    if (handMade.length) {
      this.logger.warn(
        "Skipping subscriptions of the queue that the bus doesn't make, since they were set up by something else",
        { queueArn: this.queueArn, subscriptions: handMade }
      )
    }
    return subscriptions.filter(
      (_, index) => checks[index].exists && !checks[index].handMadeBy
    )
  }

  /**
   * Lists the SNS subscriptions whose endpoint is a queue, reading every page of `ListSubscriptions`
   */
  private async listQueueSubscriptions(
    queueArn: string
  ): Promise<Subscription[]> {
    const subscriptions: Subscription[] = []
    let nextToken: string | undefined = undefined
    do {
      const response: ListSubscriptionsResponse = await this.sns.send(
        new ListSubscriptionsCommand({ NextToken: nextToken })
      )
      subscriptions.push(
        ...(response.Subscriptions ?? []).filter(
          subscription =>
            subscription.Protocol === 'sqs' &&
            subscription.Endpoint === queueArn
        )
      )
      nextToken = response.NextToken
    } while (nextToken)
    return subscriptions
  }

  /**
   * Removes a subscription. One that's already gone is left as it is.
   */
  private async unsubscribe(
    topicArn: string,
    subscriptionArn: string
  ): Promise<void> {
    this.logger.info('Unsubscribing sqs queue from sns topic', {
      serviceQueueArn: this.queueArn,
      topicArn
    })
    try {
      await this.sns.send(
        new UnsubscribeCommand({ SubscriptionArn: subscriptionArn })
      )
    } catch (error) {
      if (!isTopicMissing(error)) {
        throw error
      }
    }
  }

  /**
   * Resolves the names, ARNs and URLs of the queues and topics from the configuration
   * @throws AssertionError if a transport that receives has neither `queueArn`, nor `awsAccountId`, `awsRegion` and
   * `queueName`
   */
  private resolveResourceNames(sendOnly: boolean): void {
    this.resolveTopicName =
      this.sqsConfiguration.resolveTopicName ?? defaultResolveTopicName
    this.resolveTopicArn =
      this.sqsConfiguration.resolveTopicArn ?? defaultResolveTopicArn

    if (!sendOnly) {
      if (
        !this.sqsConfiguration.queueArn &&
        !(
          this.sqsConfiguration.awsAccountId &&
          this.sqsConfiguration.awsRegion &&
          this.sqsConfiguration.queueName
        )
      ) {
        throw new AssertionError({
          message:
            'SqsTransportConfiguration requires one of: awsAccountId and awsRegion and queueName, or queueArn'
        })
      }

      if (this.sqsConfiguration.queueArn) {
        const { accountId, region, resource } = parse(
          this.sqsConfiguration.queueArn
        )
        this.sqsConfiguration.awsAccountId = accountId
        this.sqsConfiguration.awsRegion = region
        this.sqsConfiguration.queueName = resource
        this.queueArn = this.sqsConfiguration.queueArn
      } else {
        this.queueArn = resolveQueueArn(
          this.sqsConfiguration.awsAccountId!,
          this.sqsConfiguration.awsRegion!,
          this.sqsConfiguration.queueName!
        )
      }

      this.queueUrl = resolveQueueUrl(
        this.sqsConfiguration,
        this.sqsConfiguration.queueName!
      )

      if (this.sqsConfiguration.deadLetterQueueArn) {
        const { resource } = parse(this.sqsConfiguration.deadLetterQueueArn)
        this.deadLetterQueueArn = this.sqsConfiguration.deadLetterQueueArn
        this.deadLetterQueueName = resource
      } else {
        this.deadLetterQueueName = this.sqsConfiguration.deadLetterQueueName
          ? normalizeMessageName(this.sqsConfiguration.deadLetterQueueName)
          : resolveDeadLetterQueueName()

        this.deadLetterQueueArn = resolveQueueArn(
          this.sqsConfiguration.awsAccountId!,
          this.sqsConfiguration.awsRegion!,
          this.deadLetterQueueName
        )
      }

      this.deadLetterQueueUrl = resolveQueueUrl(
        this.sqsConfiguration,
        this.deadLetterQueueName
      )
    }

    if (!(
      this.sqsConfiguration.awsAccountId && this.sqsConfiguration.awsRegion
    )) {
      throw new Error(
        `SqsTransportConfiguration must provide awsAccountId and awsRegion`
      )
    }
  }

  /**
   * Works out every queue, topic, subscription and policy the bus needs, from the names resolved by
   * `resolveResourceNames()`
   */
  private planResources({
    handlerRegistry,
    sendOnly,
    messageNames,
    sendsAnyMessage = false
  }: Pick<
    TransportProvisionOptions,
    'handlerRegistry' | 'sendOnly' | 'messageNames'
  > &
    Partial<Pick<TransportProvisionOptions, 'sendsAnyMessage'>>): SqsResources {
    const { awsAccountId, awsRegion } = this.sqsConfiguration
    const busManagedTopics = new Map<string, SqsTopic>()
    const addTopic = (messageName: string): string => {
      const topicName = this.resolveTopicName(messageName)
      const topicArn = this.resolveTopicArn(
        awsAccountId!,
        awsRegion!,
        topicName
      )
      busManagedTopics.set(topicName, { topicName, topicArn })
      return topicArn
    }
    messageNames.forEach(addTopic)
    if (sendOnly) {
      return {
        topics: [...busManagedTopics.values()],
        queues: [],
        subscriptions: [],
        sendsAnyMessage
      }
    }

    const handledTopicArns = new Set(
      handlerRegistry.getMessageNames().map(addTopic)
    )
    // The topics of custom handlers are managed outside the bus, so they're only subscribed to, by their ARN
    const externalTopicArns = handlerRegistry
      .getExternallyManagedTopicIdentifiers()
      .filter(topicArn => !handledTopicArns.has(topicArn))

    return {
      topics: [...busManagedTopics.values()],
      queues: [
        {
          queueName: this.deadLetterQueueName,
          queueArn: this.deadLetterQueueArn,
          attributes: {
            MessageRetentionPeriod: (
              this.sqsConfiguration.messageRetentionPeriod ??
              DEFAULT_MESSAGE_RETENTION
            ).toString()
          }
        },
        {
          queueName: this.sqsConfiguration.queueName!,
          queueArn: this.queueArn,
          attributes: {
            VisibilityTimeout: `${
              this.sqsConfiguration.visibilityTimeout ??
              DEFAULT_VISIBILITY_TIMEOUT
            }`,
            RedrivePolicy: JSON.stringify({
              maxReceiveCount:
                this.sqsConfiguration.maxReceiveCount ??
                DEFAULT_MAX_RECEIVE_COUNT,
              deadLetterTargetArn: this.deadLetterQueueArn
            })
          }
        }
      ],
      subscriptions: [
        ...[...handledTopicArns].map(topicArn => ({
          topicArn,
          queueArn: this.queueArn,
          external: false
        })),
        ...[...new Set(externalTopicArns)].map(topicArn => ({
          topicArn,
          queueArn: this.queueArn,
          external: true
        }))
      ],
      queuePolicy: (
        this.sqsConfiguration.queuePolicy ||
        generatePolicy(awsAccountId!, awsRegion!)
      ).trim(),
      sendsAnyMessage
    }
  }

  /**
   * The IAM policy of the least the transport needs at runtime, once its resources are provisioned. Each topic is
   * listed once, for publishing, or every topic in the account and region when the bus may publish any message.
   */
  private runtimePolicy(resources: SqsResources): JsonValue {
    const { awsAccountId, awsRegion } = this.sqsConfiguration
    const publishTargets = resources.sendsAnyMessage
      ? [
          this.resolveTopicArn(
            awsAccountId!,
            awsRegion!,
            `${this.topicNamePrefix()}*`
          )
        ]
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
    if (resources.queues.length) {
      statements.push({
        Sid: 'ReceiveMessages',
        Effect: 'Allow',
        Action: [
          'sqs:ReceiveMessage',
          'sqs:DeleteMessage',
          'sqs:ChangeMessageVisibility'
        ],
        Resource: [this.queueArn]
      })
      statements.push({
        Sid: 'DeadLetterMessages',
        Effect: 'Allow',
        Action: ['sqs:SendMessage'],
        Resource: [this.deadLetterQueueArn]
      })
      statements.push({
        Sid: 'VerifyQueues',
        Effect: 'Allow',
        Action: this.sqsConfiguration.verifyQueuePolicy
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

  /**
   * Finds the fixed prefix `resolveTopicName` adds to the default topic name, such as an environment, so a scheduler
   * can be allowed to publish to just the topics that start with it. A resolver that does anything else, such as
   * adding a suffix, can't be summed up by a prefix, so it gets none. Neither does a resolver that throws for the
   * made-up names it's probed with, such as one that only knows the bus' own messages.
   * @returns the prefix, or `''` when there's none or it can't be told
   */
  private topicNamePrefix(): string {
    const probes = ['node-ts-bus-probe-a', 'node-ts-bus-probe-b']
    const [firstProbe] = probes
    try {
      const firstTopicName = this.resolveTopicName(firstProbe)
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
          this.resolveTopicName(probe) ===
          prefix + defaultResolveTopicName(probe)
      )
      return isFixedPrefix ? prefix : ''
    } catch (error) {
      this.logger.warn(
        "Couldn't find a topic name prefix for the scheduler's publish permission, since resolveTopicName threw for a made-up message name. The runtime policy allows publishing to every topic in the account and region; narrow it by hand if that's too broad.",
        { probes, error: serializeError(error) }
      )
      return ''
    }
  }

  /**
   * Creates the SNS topic for a message the first time it's sent, when the bus provisioned at startup and the
   * message wasn't in its message types
   * @param message A message that should have a corresponding SNS topic
   */
  private async assertSnsTopic(message: Message): Promise<void> {
    const messageName = message.$name
    if (!this.registeredMessages[messageName]) {
      const snsTopicName = this.resolveTopicName(messageName)
      const snsTopicArn = this.resolveTopicArn(
        this.sqsConfiguration.awsAccountId!,
        this.sqsConfiguration.awsRegion!,
        snsTopicName
      )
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
          error
        })
        throw err
      }
    }
  }

  private async publishMessage(
    message: Message,
    messageAttributes: MessageAttributes = {
      attributes: {},
      stickyAttributes: {}
    },
    sendOptions: TransportSendOptions = {}
  ): Promise<void> {
    const attributeMap = toAttributeMap(messageAttributes, sendOptions.headers)
    const body = this.toPublishedBody(message, attributeMap)
    if (this.autoProvision) {
      await this.assertSnsTopic(message)
    }

    const topicName = this.resolveTopicName(message.$name)
    const topicArn = this.resolveTopicArn(
      this.sqsConfiguration.awsAccountId!,
      this.sqsConfiguration.awsRegion!,
      topicName
    )
    this.logger.trace('Publishing message to sns', { message, topicArn })

    this.logger.debug('Resolved message attributes', { attributeMap })

    const command = new PublishCommand({
      TopicArn: topicArn,
      Subject: message.$name,
      Message: body,
      MessageAttributes: attributeMap
    })

    this.logger.debug('Sending message to SNS', { command })

    try {
      await this.sns.send(command)
    } catch (error) {
      if (isRefusedBySns(error)) {
        throw toNotSendable(message.$name, 'SNS', error)
      }
      throw error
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

  private async makeMessageVisible(
    sqsMessage: SQSMessage,
    delay: Milliseconds
  ): Promise<void> {
    const command = new ChangeMessageVisibilityCommand({
      QueueUrl: this.queueUrl,
      ReceiptHandle: sqsMessage.ReceiptHandle!,
      VisibilityTimeout: Math.min(
        Math.max(Math.round(delay / MILLISECONDS_IN_SECONDS), 0),
        MAX_SQS_VISIBILITY_TIMEOUT_SECONDS
      )
    })

    await this.sqs.send(command)
  }

  private async deleteSqsMessage(sqsMessage: SQSMessage): Promise<void> {
    const command = new DeleteMessageCommand({
      QueueUrl: this.queueUrl,
      ReceiptHandle: sqsMessage.ReceiptHandle!
    })
    this.logger.debug('Deleting message from sqs queue', { command })
    await this.sqs.send(command)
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

  /**
   * Checks a queue is subscribed to a topic, reading every page of `ListSubscriptionsByTopic`
   * @param external whether the topic is managed outside the bus, so a refusal to read it is only logged
   */
  private async checkSubscription(
    topicArn: string,
    queueArn: string,
    external: boolean
  ): Promise<SubscriptionCheck> {
    let nextToken: string | undefined = undefined
    try {
      do {
        const response: ListSubscriptionsByTopicResponse = await this.sns.send(
          new ListSubscriptionsByTopicCommand({
            TopicArn: topicArn,
            NextToken: nextToken
          })
        )
        const isSubscribed = !!response.Subscriptions?.some(
          subscription =>
            subscription.Protocol === 'sqs' &&
            subscription.Endpoint === queueArn
        )
        if (isSubscribed) {
          return SubscriptionCheck.Exists
        }
        nextToken = response.NextToken
      } while (nextToken)
      return SubscriptionCheck.SubscriptionMissing
    } catch (error) {
      if (isTopicMissing(error)) {
        return SubscriptionCheck.TopicMissing
      }
      if (external && isAccessDenied(error)) {
        this.logger.warn(
          "Couldn't check the subscription to a topic managed outside the bus, since reading its subscriptions isn't allowed",
          { topicArn, queueArn, error }
        )
        return SubscriptionCheck.Unknown
      }
      throw error
    }
  }
}

/**
 * The SNS DataType used for boolean attribute values. SNS has no boolean type, so booleans are sent as a String
 * with a custom type suffix, which SNS allows and passes through to subscribers unchanged.
 */
const BOOLEAN_DATA_TYPE = 'String.boolean'

const toAttributeValue = (
  value: string | number | boolean
): MessageAttributeValue => ({
  DataType:
    typeof value === 'number'
      ? 'Number'
      : typeof value === 'boolean'
        ? BOOLEAN_DATA_TYPE
        : 'String',
  StringValue: value.toString()
})

/**
 * Converts message attributes to SNS message attributes, named `attributes.<key>`, `stickyAttributes.<key>`,
 * `correlationId`, `messageId`, `sentAt` and `replyTo`. Strings, numbers and booleans keep their type, including `false` and `0`. Empty strings,
 * `undefined` and `null` are left out because SNS rejects empty attribute values.
 * @param messageOptions The attributes of the message being sent
 * @returns The SNS message attributes to publish with the message
 */
export function toMessageAttributeMap(
  messageOptions: MessageAttributes
): SnsMessageAttributeMap {
  const map: SnsMessageAttributeMap = {}

  const addAttributes = (
    prefix: string,
    attributes: MessageAttributeMap | undefined
  ) =>
    Object.entries(attributes ?? {}).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== '') {
        map[`${prefix}.${key}`] = toAttributeValue(value)
      }
    })

  addAttributes('attributes', messageOptions.attributes)
  addAttributes('stickyAttributes', messageOptions.stickyAttributes)

  const topLevelAttributes = {
    correlationId: messageOptions.correlationId,
    messageId: messageOptions.messageId,
    sentAt: messageOptions.sentAt,
    replyTo: messageOptions.replyTo
  }
  Object.entries(topLevelAttributes).forEach(([name, value]) => {
    if (value) {
      // The attributes of a received message are whatever JSON its sender wrote in the envelope
      map[name] = { DataType: 'String', StringValue: String(value) }
    }
  })
  return map
}

/**
 * The SNS message attribute names the transport writes itself, which outgoing middleware can't set as headers.
 * `bus-failure` is written as an SQS message attribute on dead-lettered messages, and is reserved so it can't be
 * confused with one.
 */
const RESERVED_HEADERS = new Set([
  'correlationId',
  'messageId',
  'sentAt',
  'replyTo',
  FAILURE_HEADER
])

/**
 * Checks that no header set by outgoing middleware has a name the transport writes message attributes under
 * @throws TransportHeaderReserved if one does
 */
const assertHeadersNotReserved = (headers: TransportHeaders): void => {
  const reservedHeader = Object.keys(headers).find(
    name =>
      RESERVED_HEADERS.has(name) ||
      name.startsWith('attributes.') ||
      name.startsWith('stickyAttributes.')
  )
  if (reservedHeader) {
    throw new TransportHeaderReserved(reservedHeader, 'SqsTransport')
  }
}

/**
 * Converts the native headers set by outgoing middleware to SNS message attributes, each under its own name, with
 * types mapped as for message attributes. Empty strings are left out because SNS rejects empty attribute values.
 * @param headers The headers set by outgoing middleware
 * @returns The SNS message attributes to publish with the message
 * @throws TransportHeaderReserved if a header is named `correlationId`, `messageId`, `sentAt` or `replyTo`, or starts with
 * `attributes.` or `stickyAttributes.`, which are the names message attributes are written under
 */
export function toHeaderAttributeMap(
  headers: TransportHeaders
): SnsMessageAttributeMap {
  assertHeadersNotReserved(headers)
  const map: SnsMessageAttributeMap = {}
  Object.entries(headers).forEach(([name, value]) => {
    if (value !== '') {
      map[name] = toAttributeValue(value)
    }
  })
  return map
}

/**
 * Converts the attributes and headers of a message being sent to SNS message attributes
 * @throws TransportHeaderReserved if a header has a name message attributes are written under
 */
const toAttributeMap = (
  attributes: MessageAttributes,
  headers: TransportHeaders = {}
): SnsMessageAttributeMap => ({
  ...toHeaderAttributeMap(headers),
  ...toMessageAttributeMap(attributes)
})

/**
 * Works out how many times handling an SQS message has failed from how many times it has been received
 * @param approximateReceiveCount the message's `ApproximateReceiveCount` system attribute
 * @returns one less than the receive count, or 0 if it's missing
 */
export const toFailedAttempts = (
  approximateReceiveCount: string | undefined
): number => {
  const receiveCount = parseInt(approximateReceiveCount ?? '', 10)
  return Number.isNaN(receiveCount) ? 0 : Math.max(receiveCount - 1, 0)
}

/**
 * Reads the SNS envelope that a bus message is wrapped in from the body of an SQS message
 * @param body the body of the SQS message
 * @returns the envelope, whose `Message` is the serialized bus message
 * @throws SyntaxError if the body isn't JSON
 * @throws SnsEnvelopeMissing if the body is JSON but not an envelope, such as an S3 or EventBridge notification sent
 * straight to the queue
 */
export const parseSnsEnvelope = (body: string | undefined): SQSMessageBody => {
  const envelope = JSON.parse(body ?? '') as SQSMessageBody | null
  if (!envelope?.Message || typeof envelope.Message !== 'string') {
    throw new SnsEnvelopeMissing()
  }
  return envelope
}

export function fromMessageAttributeMap(
  sqsAttributes: SqsMessageAttributes | undefined
): MessageAttributes {
  const messageOptions: MessageAttributes = {
    attributes: {},
    stickyAttributes: {}
  }

  if (sqsAttributes) {
    messageOptions.correlationId = sqsAttributes.correlationId?.Value
    if (sqsAttributes.messageId) {
      messageOptions.messageId = sqsAttributes.messageId.Value
    }
    if (sqsAttributes.sentAt) {
      messageOptions.sentAt = sqsAttributes.sentAt.Value
    }
    if (sqsAttributes.replyTo) {
      messageOptions.replyTo = sqsAttributes.replyTo.Value
    }

    const attributes: MessageAttributeMap = {}
    const stickyAttributes: MessageAttributeMap = {}

    Object.keys(sqsAttributes).forEach(key => {
      let cleansedKey: string | undefined
      if (key.startsWith('attributes.')) {
        cleansedKey = key.substring('attributes.'.length)
        attributes[cleansedKey] = getAttributeValue(sqsAttributes, key)
      } else if (key.startsWith('stickyAttributes.')) {
        cleansedKey = key.substring('stickyAttributes.'.length)
        stickyAttributes[cleansedKey] = getAttributeValue(sqsAttributes, key)
      }
    })

    messageOptions.attributes = Object.keys(attributes).length ? attributes : {}
    messageOptions.stickyAttributes = Object.keys(stickyAttributes).length
      ? stickyAttributes
      : {}
  }

  return messageOptions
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

/**
 * Whether SQS rejected a request because its queue doesn't exist, whichever protocol reported it
 */
const isQueueMissing = (error: unknown): boolean =>
  error instanceof QueueDoesNotExist ||
  ['QueueDoesNotExist', 'AWS.SimpleQueueService.NonExistentQueue'].includes(
    (error as { name?: string } | undefined)?.name ?? ''
  )

/**
 * Whether SQS rejected a message for what's in it, such as its size, the number of its attributes or a character that
 * isn't allowed, whichever protocol reported it
 */
const isMessageInvalid = (error: unknown): boolean =>
  /^Invalid(ParameterValue|MessageContents)/.test(
    (error as { name?: string } | undefined)?.name ?? ''
  )

/**
 * Whether SNS refused a request because the caller isn't allowed to make it
 */
const isAccessDenied = (error: unknown): boolean =>
  [
    'AuthorizationErrorException',
    'AuthorizationError',
    'AccessDenied',
    'AccessDeniedException'
  ].includes((error as { name?: string } | undefined)?.name ?? '')

/**
 * The region and account a topic is in
 */
const toTopicLocation = (topicArn: string): string => {
  const { accountId, region } = parse(topicArn)
  return `${region}:${accountId}`
}

/**
 * Whether a topic is the one named, by its ARN or its name
 */
const isTopicNamed = (topicArn: string, name: string): boolean =>
  topicArn === name || parse(topicArn).resource === name

/**
 * The subscription ARNs of the approved resources that are SNS subscriptions
 */
const toApprovedSubscriptionArns = (
  resources: ProvisionedResource[]
): Set<string> =>
  new Set(
    resources
      .filter(({ type }) => type === 'sns-subscription')
      .map(({ properties }) => properties?.subscriptionArn)
      .filter((arn): arn is string => typeof arn === 'string')
  )

/**
 * Whether SNS rejected a request because its topic doesn't exist
 */
const isTopicMissing = (error: unknown): boolean =>
  ['NotFoundException', 'NotFound'].includes(
    (error as { name?: string } | undefined)?.name ?? ''
  )

/**
 * Converts SNS message attributes to the `{ Type, Value }` form SNS writes them in when it delivers a message to a
 * subscribed queue
 */
const toEnvelopeAttributes = (
  attributeMap: SnsMessageAttributeMap
): SqsMessageAttributes =>
  Object.fromEntries(
    Object.entries(attributeMap).map(([name, value]) => [
      name,
      { Type: value.DataType!, Value: value.StringValue! }
    ])
  )

function getAttributeValue(
  attributes: SqsMessageAttributes,
  key: string
): string | number | boolean {
  const attribute = attributes[key]
  if (attribute.Type === 'Number') {
    return Number(attribute.Value)
  }
  if (attribute.Type === BOOLEAN_DATA_TYPE) {
    return attribute.Value === 'true'
  }
  return attribute.Value
}
