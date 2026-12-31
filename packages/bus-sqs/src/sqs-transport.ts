import { SNSClient } from '@aws-sdk/client-sns'
import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  ReceiveMessageCommandOutput,
  SendMessageCommand,
  SendMessageCommandInput,
  SQSClient,
  Message as SQSMessage
} from '@aws-sdk/client-sqs'
import { parse } from '@aws-sdk/util-arn-parser'
import {
  closeOrDestroy,
  ConnectionHealth,
  CoreDependencies,
  createMessageFailure,
  DisposeOptions,
  EndpointNotFound,
  FAILURE_HEADER,
  Logger,
  MessageFailure,
  ProvisioningPlan,
  PruningPlan,
  ReturnAddressInvalid,
  serializeError,
  toFailureHeader,
  Transport,
  TransportDeadLetters,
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
  MessageAttributes
} from '@node-ts/bus-messages'
import { AbortableRequests } from './abortable-requests'
import {
  assertPublishable,
  assertReplySendable,
  DEFAULT_MAX_MESSAGE_SIZE,
  getPublishedSize,
  isRefusedBySns,
  toNotSendable
} from './assert-sendable'
import {
  explainError,
  isAccessDenied,
  isMessageInvalid,
  isQueueMissing,
  isRefusedBySnsPolicy,
  isTopicMissing
} from './aws-error'
import {
  SqsMessageNoLongerHeld,
  SqsTransportDisposed,
  SqsVisibilityTimeoutUnknown
} from './error'
import { PendingReads } from './pending-reads'
import { parseQueueAddress, QueueAddress } from './queue-address'
import { isFifo, resolveQueueUrl } from './queue-resolvers'
import { SnsPublisher } from './sns-publisher'
import { SqsDeadLetterReader } from './sqs-dead-letter-reader'
import {
  fromMessageAttributeMap,
  parseSnsEnvelope,
  SnsMessageAttributeMap,
  SQSMessageBody,
  toAttributeMap,
  toEnvelopeAttributes
} from './sqs-message-attributes'
import { QueueSettings, SqsProvisioner } from './sqs-provisioner'
import { SqsResourceNames } from './sqs-resource-names'
import { SqsSubscriptionPruner } from './sqs-subscription-pruner'
import { describeProvisioning, planResources } from './sqs-topology'
import { SqsTransportConfiguration } from './sqs-transport-configuration'

// How messages are written to SNS and read back, which the transport's callers use with it
export * from './sqs-message-attributes'

/**
 * The longest SQS can hide a message for, counted from when it received the request that fetched the message. Retry delays are cut to end within it.
 */
export const MAX_SQS_VISIBILITY_TIMEOUT_SECONDS: Seconds = 43200
/**
 * Kept free at the end of that limit. SQS counts from when it receives the receive request, which a long poll can hold
 * for up to 20 seconds before the transport has the answer and starts its clock, and it gets the change of the message's
 * visibility after it's sent, which can be retried
 */
const VISIBILITY_TIMEOUT_MARGIN_SECONDS: Seconds = 30
/**
 * How long ago a message that this transport didn't receive is taken to have been received. Lambda can wait 5 minutes
 * to fill a batch, and then runs for up to 90 (on Lambda Managed Instances), and its events don't say when the message
 * was received.
 */
const UNKNOWN_RECEIVE_AGE_SECONDS: Seconds = 95 * 60
const MILLISECONDS_IN_SECONDS = 1000
const DEFAULT_WAIT_TIME_SECONDS = 10
/**
 * How many characters of an error's message are kept when a dead letter would be too large otherwise
 */
const SHORT_ERROR_LENGTH = 100
/**
 * How long after a poll should have ended SQS counts as not answering
 */
const POLL_ANSWER_TIMEOUT_MS = 10_000
/**
 * How long a read of the queue's visibility timeout may take before messages are received without renewing them. The AWS SDK
 * has no limit of its own.
 */
const TIMEOUT_READ_MS = 5_000
/**
 * How many failures of messages whose visibility timeout had ended are kept until SQS delivers them again. Others may have
 * been given to another instance. A message whose failure was let go of is only handled once more.
 */
const MAX_LATE_FAILURES = 1_000
/**
 * How to fix a return address the transport doesn't send to
 */
const RETURN_ADDRESS_HELP =
  "The return address must be the name of a standard SQS queue, or its URL, such as https://sqs.us-east-1.amazonaws.com/123456789012/orders-service. Check the replyTo set by the sender, which is on the message being replied to. A URL on another host, such as LocalStack, is only accepted when this transport's SQSClient sends its requests there: set endpoint on the client, or useQueueUrlAsEndpoint: false to use AWS_ENDPOINT_URL."

/**
 * How to get a topic for a message, added to the error of SNS for a send to one that has none
 */
const HOW_TO_PROVISION =
  'Unless the bus handles the message, lists it with withSentMessages() or has message types for it, add it to withSentMessages() where the bus is configured. Then run `bus provision` from @node-ts/bus-cli with deploy credentials'

type Seconds = number
type Milliseconds = number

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
 * A time on both clocks. `performance.now()` never jumps, but it stands still while a machine is suspended, when only
 * `Date.now()` moves on.
 */
interface Instant {
  monotonic: Milliseconds
  wall: Milliseconds
}

const getInstant = (): Instant => ({
  monotonic: performance.now(),
  wall: Date.now()
})

const millisecondsSince = ({ monotonic, wall }: Instant): Milliseconds =>
  Math.max(performance.now() - monotonic, Date.now() - wall)

/**
 * Ends a request that isn't answered in time. `AbortSignal.timeout()` only takes whole numbers from 0.
 */
const abortAfter = (delay: Milliseconds): AbortSignal =>
  AbortSignal.timeout(Math.max(0, Math.ceil(delay)))

/**
 * What the transport keeps of a message it received
 */
interface SqsReceipt {
  /**
   * When it was received, on the clock of `performance.now()`
   */
  readonly receivedAt: Milliseconds
  /**
   * When its visibility timeout last started
   */
  heldSince: Instant
  /**
   * How long that timeout is, or undefined if it isn't known. Until it's renewed, the queue may have hidden it for longer.
   */
  leaseMs: Milliseconds | undefined
  isRenewed?: boolean
  /**
   * The renewal that SQS hasn't answered yet. It never rejects.
   */
  renewal?: Promise<unknown>
}

/**
 * Sends messages through SNS topics, and receives them from an SQS queue that's subscribed to them
 */
export class SqsTransport implements Transport<SQSMessage> {
  /**
   * Each message goes through an SNS topic of its own
   */
  readonly hasMessageTopics = true

  /**
   * Reads, replays and removes the dead letters of this service. Services can share the queue, and SQS can't show a message
   * without hiding it, so each is hidden from others for up to 5 minutes, or until a look ends. It needs
   * `sqs:ReceiveMessage`, `sqs:ChangeMessageVisibility`, `sqs:GetQueueAttributes` and `sqs:DeleteMessage` on the dead letter
   * queue, and `sqs:SendMessage` on the service queue, which a running service doesn't all have.
   */
  readonly deadLetters: TransportDeadLetters

  private coreDependencies: CoreDependencies
  private logger: Logger
  private reportUnreadableMessage: TransportInitializationOptions['reportUnreadableMessage']
  private readonly names: SqsResourceNames
  private provisioner: SqsProvisioner
  private pruner: SqsSubscriptionPruner
  private readonly pendingRequests = new AbortableRequests()
  private readonly sqs: SQSClient
  private readonly sns: SNSClient
  private readonly publisher: SnsPublisher
  /**
   * The clients the transport created for its own region, which it destroys when it's disposed
   */
  private readonly ownClients: (SQSClient | SNSClient)[] = []
  /**
   * Whether the bus provisioned at startup, so topics of messages that weren't provisioned are created as they're
   * sent
   */
  private autoProvision = false
  private isDisposed = false
  /**
   * The polls of the queue since the transport last started, which it doesn't in Lambda or when it only sends
   */
  private polls: { reads: PendingReads; startedAt: Date } | undefined
  /**
   * What's known of each message this transport received. It's kept off the message, which is handed to users.
   */
  private readonly receipts = new WeakMap<SQSMessage, SqsReceipt>()
  /**
   * Why messages were to be dead-lettered whose visibility timeout had ended, by the id SQS gave them. Each is dead-lettered
   * when it's next received, without handling it again. The oldest come first.
   */
  private readonly lateFailures = new Map<string, MessageFailure>()
  /**
   * The settings of the queue, and when they were asked for on the clock of `performance.now()`
   */
  private queueSettings: (QueueSettings & { readAt: number }) | undefined
  /**
   * The read of them that's in progress, until one succeeds or isn't allowed. It never rejects.
   */
  private settingsRead: Promise<void> | undefined
  private numFailedSettingsReads = 0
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

  /**
   * An AWS SQS Transport adapter for @node-ts/bus
   * @param sqsConfiguration Settings to use when resolving queues and topics
   * @param sqs A preconfigured SQS service to use instead of the default. Unless it sets `endpoint` or
   * `useQueueUrlAsEndpoint: false`, the SDK sends requests for a queue to AWS even when `AWS_ENDPOINT_URL` is set.
   * With a concurrency above 50, set the `maxSockets` of its `requestHandler` higher than that.
   * @param sns A preconfigured SNS service to use instead of the default
   */
  constructor(
    private readonly sqsConfiguration: SqsTransportConfiguration,
    sqs?: SQSClient,
    sns?: SNSClient
  ) {
    const { queueArn, awsRegion } = sqsConfiguration
    // The names of the queue and topics use the ARN's region too, and AWS refuses requests signed for another
    const region = queueArn ? parse(queueArn).region : awsRegion
    if (!sqs) {
      sqs = new SQSClient({
        region,
        // The transport builds AWS queue URLs itself. By default the SDK sends requests to the URL's host, even when
        // the environment sets another endpoint, such as LocalStack or a VPC endpoint.
        useQueueUrlAsEndpoint: false,
        // Every worker that waits for a message holds a connection. With the SDK's limit of 50, more workers than that
        // would have deletes wait for a poll to end. There are only as many as the bus' concurrency and its replies need.
        requestHandler: {
          httpAgent: { maxSockets: Infinity },
          httpsAgent: { maxSockets: Infinity }
        }
      })
      this.ownClients.push(sqs)
    }
    if (!sns) {
      sns = new SNSClient({ region })
      this.ownClients.push(sns)
    }
    this.sqs = this.pendingRequests.through(sqs)
    this.sns = this.pendingRequests.through(sns)
    this.publisher = new SnsPublisher(
      this.sns,
      this.pendingRequests,
      this.maxMessageSize
    )
    this.names = new SqsResourceNames(sqsConfiguration)
    this.deadLetters = new SqsDeadLetterReader(
      this.sqs,
      this.names,
      () => this.logger
    )
  }

  private get maxMessageSize(): number {
    return this.sqsConfiguration.maxMessageSize ?? DEFAULT_MAX_MESSAGE_SIZE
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
   * How long the queue hides a message once it's received or renewed, as last read from the queue. It's `undefined` until
   * the first message is received, and if reading it isn't allowed. Nothing is renewed then.
   */
  get leaseMs(): Milliseconds | undefined {
    return this.queueSettings?.visibilityTimeout
  }

  /**
   * The URL of the queue this transport reads from. It's set once the bus is initialized or provisioned, and stays
   * `undefined` if the bus only sends.
   */
  get queueUrl(): string | undefined {
    return this.names.queueUrl
  }

  /**
   * The URL of the queue that messages are moved to once they've failed too often. It's set when `queueUrl` is.
   */
  get deadLetterQueueUrl(): string | undefined {
    return this.names.deadLetterQueueUrl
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
   * Has the next poll of the queue answer at once, rather than wait for a message, so that `bus.health()` soon knows
   * whether the queue can be read
   */
  async start(): Promise<void> {
    this.polls = {
      reads: new PendingReads(
        this.waitTimeSeconds * 1_000 + POLL_ANSWER_TIMEOUT_MS
      ),
      startedAt: new Date()
    }
  }

  /**
   * Says whether SQS answers the polls of the queue. While every worker is handling a message, there are none, so the
   * last answer stands. In Lambda, and on a bus that only sends, it's `unknown`.
   * @returns the state of the connection
   */
  connectionHealth(): ConnectionHealth {
    if (!this.polls) {
      return { status: 'unknown' }
    }
    const { reads, startedAt } = this.polls
    const { answeredAt, overdueSince } = reads
    if (overdueSince) {
      return {
        status: 'down',
        since: overdueSince,
        answeredAt,
        reason: 'SQS did not answer in time'
      }
    }
    return answeredAt
      ? { status: 'up', answeredAt }
      : {
          status: 'down',
          since: startedAt,
          reason: 'SQS has not answered a poll of the queue yet'
        }
  }

  private get waitTimeSeconds(): number {
    return this.sqsConfiguration.waitTimeSeconds ?? DEFAULT_WAIT_TIME_SECONDS
  }

  /**
   * Waits for the requests in progress, then destroys the clients the transport created. Those it was given are left as
   * they are.
   * @param options once its signal is aborted, the requests in progress are too, on any client
   */
  async dispose(options?: DisposeOptions): Promise<void> {
    this.isDisposed = true
    await closeOrDestroy(
      async () => this.pendingRequests.settled(),
      () => this.pendingRequests.abort(),
      options?.signal
    )
    this.regionalClients.forEach(({ client }) => client.destroy())
    this.regionalClients.clear()
    this.ownClients.forEach(client => client.destroy())
  }

  prepare(coreDependencies: CoreDependencies): void {
    this.coreDependencies = coreDependencies
    this.logger = coreDependencies.loggerFactory(
      '@node-ts/bus-sqs:sqs-transport'
    )
    this.provisioner = new SqsProvisioner(
      this.sqs,
      this.sns,
      this.names,
      this.sqsConfiguration,
      this.logger
    )
    this.pruner = new SqsSubscriptionPruner(
      this.sns,
      this.names,
      this.sqsConfiguration,
      this.logger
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
   * @throws NotFoundException from SNS if the topic doesn't exist, or AuthorizationErrorException if the service isn't
   * allowed to publish to it, with how to provision the topic added to its message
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
   * @throws NotFoundException from SNS if the topic doesn't exist, or AuthorizationErrorException if the service isn't
   * allowed to publish to it, with how to provision the topic added to its message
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
    this.logger.debug('Sending message straight to sqs queue', {
      messageName: message.$name,
      messageId: messageAttributes.messageId
    })
    try {
      await this.sendToRegion(region, command)
    } catch (error) {
      if (isQueueMissing(error)) {
        throw new EndpointNotFound('SqsTransport', error)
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
    assertPublishable(message.$name, body, attributeMap, this.maxMessageSize)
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
   * @throws SqsTransportDisposed if it's for another region and the transport was disposed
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
    // It may have been disposed since, and would never destroy a client created now
    if (this.isDisposed) {
      throw new SqsTransportDisposed()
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
      await this.pendingRequests.through(regionalClient.client).send(command)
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
   * @throws SqsMessageNoLongerHeld if its visibility timeout has ended, so SQS delivers it again. If that's to this transport,
   * it then dead-letters the message with this failure, and doesn't return it to the bus. On a queue without a redrive policy
   * the message is copied all the same, since nothing else might ever dead-letter it. So is one that this transport didn't
   * receive, such as from a Lambda event.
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
   * copy on every attempt, so it's sent again with less of the metadata, which still says whose the message is, and then
   * without it. The limits aren't checked here, since they've changed before and the maximum size is set on each queue.
   *
   * If the copy can't be sent, the message is kept on the service queue. It isn't sent once the message's visibility timeout
   * has ended, since every receiver that had the message would add one, unless the queue has no redrive policy.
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
      ...(isFifo(this.names.deadLetterQueueUrl)
        ? {
            MessageGroupId: sqsMessage.Attributes?.MessageGroupId,
            MessageDeduplicationId: sqsMessage.MessageId
          }
        : {})
    }
    const { stack: _stack, message, ...error } = failure.error
    const shorter: MessageFailure = {
      ...failure,
      error: { ...error, message: message.slice(0, SHORT_ERROR_LENGTH) }
    }
    for (const kept of [failure, shorter, undefined]) {
      await this.assertMayCopy(sqsMessage, failure)
      // A replayed message still has the metadata of its earlier failure, which would give the wrong reason
      const messageAttributes = { ...copy.MessageAttributes }
      delete messageAttributes[FAILURE_HEADER]
      if (kept) {
        messageAttributes[FAILURE_HEADER] = {
          DataType: 'String',
          StringValue: toFailureHeader(kept)
        }
      }
      try {
        await this.sqs.send(
          new SendMessageCommand({
            ...copy,
            MessageAttributes: messageAttributes
          })
        )
        break
      } catch (error) {
        if (!kept || !isMessageInvalid(error)) {
          throw error
        }
        this.logger.warn(
          `SQS rejected the copy of a message for the dead letter queue, so it will be sent ${kept === failure ? 'with less of' : 'without'} its failure metadata`,
          {
            messageId: sqsMessage.MessageId,
            failure,
            error: serializeError(error)
          }
        )
      }
    }

    await this.deleteSqsMessage(sqsMessage)
  }

  /**
   * Makes sure that a copy of a message on the dead letter queue would be the only one. Once its visibility timeout has
   * ended, another receiver may have it. SQS can't be asked: `MessageNotInflight` is also right for a message that another
   * receiver has dead-lettered. So the failure is kept until this transport holds the message again.
   *
   * That can take several deliveries, since other instances get it too, and a process that stops loses what it kept. Only the
   * queue's redrive policy is sure to end them. Without one the copy is made anyway: two dead letters are better than none.
   * @throws SqsMessageNoLongerHeld if SQS may have delivered the message to another receiver
   */
  private async assertMayCopy(
    sqsMessage: SQSMessage,
    failure: MessageFailure
  ): Promise<void> {
    const receipt = this.receipts.get(sqsMessage)
    if (
      !receipt ||
      !(await this.hasLeaseEnded(receipt)) ||
      !this.queueSettings!.hasRedrivePolicy
    ) {
      return
    }
    const { MessageId: sqsMessageId } = sqsMessage
    if (sqsMessageId) {
      this.lateFailures.set(sqsMessageId, failure)
      if (this.lateFailures.size > MAX_LATE_FAILURES) {
        const [oldest] = this.lateFailures.keys()
        this.lateFailures.delete(oldest)
      }
    }
    throw new SqsMessageNoLongerHeld(sqsMessageId, failure.messageId)
  }

  async readNextMessage(): Promise<TransportMessage<SQSMessage> | undefined> {
    if (!this.queueSettings) {
      this.settingsRead ??= this.tryReadQueueSettings()
      if (!this.numFailedSettingsReads) {
        // Only for the first, so that messages are still received if SQS doesn't answer it
        await this.settingsRead
      }
    }
    const result = await this.poll()
    const heldSince = getInstant()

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
    this.receipts.set(sqsMessage, {
      receivedAt: heldSince.monotonic,
      heldSince,
      leaseMs: this.leaseMs
    })
    this.logger.debug('Received message from SQS', {
      sqsMessageId: sqsMessage.MessageId
    })

    const lateFailure = this.lateFailures.get(sqsMessage.MessageId!)
    if (lateFailure) {
      this.logger.warn(
        'Message failed after its visibility timeout had ended, so it is sent to the dead letter queue now that SQS delivered it again',
        {
          sqsMessageId: sqsMessage.MessageId,
          messageId: lateFailure.messageId
        }
      )
      await this.deadLetterSqsMessage(sqsMessage, lateFailure)
      return undefined
    }

    let messageId: string | undefined
    try {
      /*
        When messages are sent via SNS and then published to an SQS, the content that was sent
        by the consumer is wrapped in an SNS envelope. This is accounted for in order to fetch
        the actual consumer domain message.
      */
      const snsMessage = parseSnsEnvelope(sqsMessage.Body)

      const attributes = fromMessageAttributeMap(snsMessage.MessageAttributes)
      messageId = attributes.messageId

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
        {
          sqsMessageId: sqsMessage.MessageId,
          messageId,
          error: serializeError(error)
        }
      )

      const failure = createMessageFailure(error, {
        failedAttempts:
          toFailedAttempts(sqsMessage.Attributes?.ApproximateReceiveCount) + 1,
        endpoint: this.endpointName,
        messageId
      })
      const deadLettered = this.deadLetterSqsMessage(sqsMessage, failure)
      this.reportUnreadableMessage?.(failure, deadLettered)
      await deadLettered
      return undefined
    }
  }

  private async poll(): Promise<ReceiveMessageCommandOutput> {
    const reads = this.polls?.reads
    const isFirst = !!reads && reads.isEmpty && !reads.answeredAt
    const command = new ReceiveMessageCommand({
      QueueUrl: this.queueUrl,
      WaitTimeSeconds: isFirst ? 0 : this.waitTimeSeconds,
      MaxNumberOfMessages: 1,
      MessageAttributeNames: ['.*'],
      MessageSystemAttributeNames: ['ApproximateReceiveCount', 'MessageGroupId']
    })
    const send = async () => this.sqs.send(command)
    return reads ? reads.track(send) : send()
  }

  async deleteMessage(message: TransportMessage<SQSMessage>): Promise<void> {
    await this.deleteSqsMessage(message.raw)
  }

  /**
   * Makes a message visible again after `delay`, by changing its visibility timeout. SQS counts each receive, which
   * is how `failedAttempts` goes up.
   * @param message the message to return
   * @param delay how long until it can be received again, in milliseconds. It's rounded to whole seconds, and cut to
   * end within 12 hours (`MAX_SQS_VISIBILITY_TIMEOUT_SECONDS`) of when the message was received, less 30 seconds. A
   * message this transport didn't receive, such as one from a Lambda event, is taken to have been received 95 minutes
   * ago.
   *
   * It first waits for a renewal that SQS hasn't answered, which would otherwise undo the delay if it arrived last. A message
   * whose visibility timeout has ended is left as it is: another receiver may have it, and SQS would show it to a third.
   */
  async returnMessage(
    message: TransportMessage<SQSMessage>,
    delay: Milliseconds
  ): Promise<void> {
    const receipt = this.receipts.get(message.raw)
    await receipt?.renewal
    if (receipt && (await this.hasLeaseEnded(receipt))) {
      this.logger.warn(
        'Message was not returned, because its visibility timeout has ended, so SQS delivers it again anyway. If its handler takes long, have it stop on ctx.signal, or raise the limit of withMaxLeaseRenewal().',
        {
          sqsMessageId: message.raw.MessageId,
          messageId: message.attributes.messageId
        }
      )
      return
    }
    await this.makeMessageVisible(message.raw, delay)
  }

  /**
   * Hides a message that's being handled for another visibility timeout. SQS accepts that from a receiver that no longer
   * has the message, so once its time has ended this doesn't renew it. It gets a third of the timeout to be answered.
   *
   * It first makes sure that it knows the timeout that the queue had when it hid the message, or this could shorten it.
   * @param message the message to renew
   * @returns whether the transport still holds it
   * @throws an error from SQS, such as when the message would be hidden for over 12 hours since it was received
   */
  async renewLease({ raw }: TransportMessage<SQSMessage>): Promise<boolean> {
    const receipt = this.receipts.get(raw)
    if (!receipt) {
      return false
    }
    // It may only have been read just after the message was received
    receipt.leaseMs ??= this.leaseMs
    if (!receipt.leaseMs) {
      return false
    }
    const renewal = this.renew(
      raw,
      receipt,
      performance.now() + receipt.leaseMs / 3
    )
    receipt.renewal = renewal.catch(() => undefined)
    return renewal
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
   *
   * If `withMaxLeaseRenewal()` was called, it then checks that it can read the queue's visibility timeout, to renew
   * messages with. Otherwise that's read before the first message is received, and if it isn't allowed, a warning is logged
   * and nothing is renewed.
   * @param options the messages the bus handles and sends, and whether to check its resources
   * @throws ResourcesNotProvisioned if a queue, topic, subscription or the policy doesn't exist
   * @throws SqsVisibilityTimeoutUnknown if it can't read the visibility timeout, and `withMaxLeaseRenewal()` was called.
   * With `withResourceVerification(false)` it isn't checked.
   */
  async initialize(options: TransportInitializationOptions): Promise<void> {
    this.reportUnreadableMessage = options.reportUnreadableMessage
    this.names.resolve(options.sendOnly)
    this.autoProvision = options.autoProvision
    if (!options.sendOnly) {
      // Before the first message is received, since checking its return address can't wait
      await this.loadClientEndpoint()
    }
    if (options.verifyResources && !options.sendOnly) {
      await this.provisioner.verify(
        planResources(this.names, this.sqsConfiguration, options)
      )
    }
    if (options.verifyResources && options.requiresLeaseRenewal) {
      try {
        await this.readQueueSettings()
      } catch (error) {
        throw new SqsVisibilityTimeoutUnknown(this.names.queueArn, error)
      }
    }
  }

  /**
   * Finds which messages have no SNS topic. It needs `sns:GetTopicAttributes` on the topics.
   * @param messageNames the `$name` of each message to check
   * @returns a description of each topic that doesn't exist
   * @throws SqsTopicCheckRefused if SNS doesn't allow the service to check a topic, so it isn't known whether it exists
   */
  async findMissingMessageTopics(messageNames: string[]): Promise<string[]> {
    return this.provisioner.findMissingTopics(messageNames)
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
    this.names.resolve(options.sendOnly)
    const resources = planResources(this.names, this.sqsConfiguration, options)
    const plan = describeProvisioning(
      resources,
      this.names,
      this.sqsConfiguration,
      this.logger
    )
    if (options.dryRun) {
      return plan
    }

    this.logger.info('Provisioning SQS and SNS resources', {
      resources: plan.resources.length
    })
    await this.provisioner.provision(resources, options)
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
    this.names.resolve(false)
    return this.pruner.prune(
      planResources(this.names, this.sqsConfiguration, options),
      options
    )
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
      await this.provisioner.createTopicOnce(message.$name)
    }

    const topicName = this.names.topicName(message.$name)
    const topicArn = this.names.topicArn(topicName)
    this.logger.debug('Sending message to SNS', {
      messageName: message.$name,
      messageId: messageAttributes.messageId,
      topicArn
    })

    try {
      await this.publisher.publish(
        {
          TopicArn: topicArn,
          Subject: message.$name,
          Message: body,
          MessageAttributes: attributeMap
        },
        getPublishedSize(body, attributeMap)
      )
    } catch (error) {
      if (isRefusedBySns(error)) {
        throw toNotSendable(message.$name, 'SNS', error)
      }
      if (isTopicMissing(error)) {
        throw explainError(
          error,
          `SqsTransport can't send ${message.$name}, because its SNS topic ${topicArn} doesn't exist. ${HOW_TO_PROVISION}.`
        )
      }
      if (isRefusedBySnsPolicy(error)) {
        throw explainError(
          error,
          `SqsTransport can't send ${message.$name}, because SNS doesn't allow the service to publish to ${topicArn}. SNS can say the same of a topic that isn't provisioned, when the service's policy doesn't cover it. ${HOW_TO_PROVISION}, and give the service the policy that --permissions prints.`
        )
      }
      throw error
    }
  }

  /**
   * @param answerBy when to give up, on the clock of `performance.now()`
   */
  private async renew(
    message: SQSMessage,
    receipt: SqsReceipt,
    answerBy: Milliseconds
  ): Promise<boolean> {
    await this.updateLease(receipt, abortAfter(answerBy - performance.now()))
    if (await this.hasLeaseEnded(receipt)) {
      return false
    }
    const heldSince = getInstant()
    const msLeft = receipt.leaseMs! - millisecondsSince(receipt.heldSince)
    const leaseMs = Math.max(
      receipt.leaseMs!,
      this.queueSettings!.visibilityTimeout
    )
    await this.sqs.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: this.queueUrl,
        ReceiptHandle: message.ReceiptHandle!,
        VisibilityTimeout: leaseMs / MILLISECONDS_IN_SECONDS
      }),
      {
        // One that's answered after the lease may have got there once SQS had given the message to another receiver
        abortSignal: abortAfter(
          Math.min(answerBy - heldSince.monotonic, msLeft)
        )
      }
    )
    Object.assign(receipt, { heldSince, leaseMs, isRenewed: true })
    return true
  }

  /**
   * Whether a message's visibility timeout has ended. It's taken not to have if that timeout isn't known.
   */
  private async hasLeaseEnded(receipt: SqsReceipt): Promise<boolean> {
    // It may only have been read since the message was received
    receipt.leaseMs ??= this.leaseMs
    const isOver = () =>
      !!receipt.leaseMs &&
      millisecondsSince(receipt.heldSince) >= receipt.leaseMs
    if (!isOver()) {
      return false
    }
    // If it can't be read, what's known counts
    await this.updateLease(receipt, abortAfter(TIMEOUT_READ_MS)).catch(
      () => undefined
    )
    return isOver()
  }

  /**
   * Corrects how long a message is hidden for, if the queue's visibility timeout was raised since it was last read. That's
   * read again if it wasn't since the message was received, which is once for all that were received by then. It's never
   * shortened, since the message may have been received before the queue's was.
   * @throws an error from SQS if it can't be read
   */
  private async updateLease(
    receipt: SqsReceipt,
    abortSignal?: AbortSignal
  ): Promise<void> {
    if (receipt.isRenewed) {
      return
    }
    if (this.queueSettings!.readAt < receipt.receivedAt) {
      await this.readQueueSettings(abortSignal)
    }
    receipt.leaseMs = Math.max(
      receipt.leaseMs!,
      this.queueSettings!.visibilityTimeout
    )
  }

  /**
   * Reads the settings of the queue, which can differ from the configuration's if other tooling made the queue
   */
  private async readQueueSettings(abortSignal?: AbortSignal): Promise<void> {
    const readAt = performance.now()
    const settings = await this.provisioner.readQueueSettings(abortSignal)
    this.queueSettings = { ...settings, readAt }
  }

  /**
   * Reads the settings of the queue before the first message is received. It's tried again with the next receive, which doesn't
   * wait for it, unless it isn't allowed.
   */
  private async tryReadQueueSettings(): Promise<void> {
    try {
      await this.readQueueSettings(abortAfter(TIMEOUT_READ_MS))
    } catch (error) {
      const isDenied = isAccessDenied(error)
      if (!isDenied) {
        this.settingsRead = undefined
      }
      this.numFailedSettingsReads++
      // One failure can be a hiccup. Several are only worth one warning, since every receive tries again.
      this.logger[
        isDenied || this.numFailedSettingsReads === 2 ? 'warn' : 'debug'
      ](
        `Could not read the queue's visibility timeout, so messages are not renewed while they are handled. One whose handler outlasts it is handled again. ${isDenied ? 'Allow sqs:GetQueueAttributes on the queue.' : 'It is tried again with the next receive.'}`,
        { queueArn: this.names.queueArn, error: serializeError(error) }
      )
    }
  }

  private async makeMessageVisible(
    sqsMessage: SQSMessage,
    delay: Milliseconds
  ): Promise<void> {
    // SQS refuses a timeout that would end over 12 hours after the receive request, rather than cutting it
    const receivedAt = this.receipts.get(sqsMessage)?.receivedAt
    const age =
      receivedAt === undefined
        ? UNKNOWN_RECEIVE_AGE_SECONDS
        : (performance.now() - receivedAt) / MILLISECONDS_IN_SECONDS
    const secondsLeft = Math.floor(
      MAX_SQS_VISIBILITY_TIMEOUT_SECONDS -
        VISIBILITY_TIMEOUT_MARGIN_SECONDS -
        age
    )

    const command = new ChangeMessageVisibilityCommand({
      QueueUrl: this.queueUrl,
      ReceiptHandle: sqsMessage.ReceiptHandle!,
      VisibilityTimeout: Math.max(
        Math.min(Math.round(delay / MILLISECONDS_IN_SECONDS), secondsLeft),
        0
      )
    })

    await this.sqs.send(command)
  }

  private async deleteSqsMessage(sqsMessage: SQSMessage): Promise<void> {
    const command = new DeleteMessageCommand({
      QueueUrl: this.queueUrl,
      ReceiptHandle: sqsMessage.ReceiptHandle!
    })
    this.logger.debug('Deleting message from sqs queue', {
      sqsMessageId: sqsMessage.MessageId
    })
    await this.sqs.send(command)
    this.lateFailures.delete(sqsMessage.MessageId!)
  }
}

/**
 * Works out how many times handling an SQS message has failed from how many times it has been received
 * @param approximateReceiveCount the message's `ApproximateReceiveCount` system attribute
 * @returns one less than the receive count, or 0 if it's missing
 * @internal
 */
export const toFailedAttempts = (
  approximateReceiveCount: string | undefined
): number => {
  const receiveCount = parseInt(approximateReceiveCount ?? '', 10)
  return Number.isNaN(receiveCount) ? 0 : Math.max(receiveCount - 1, 0)
}
