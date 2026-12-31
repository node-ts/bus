import {
  closeOrDestroy,
  ConnectionHealth,
  CoreDependencies,
  createMessageFailure,
  DEFAULT_DEAD_LETTER_QUEUE_NAME,
  DisposeOptions,
  EndpointNotFound,
  Logger,
  MessageFailure,
  MessageNotSendable,
  Milliseconds,
  ProvisioningPlan,
  PruningPlan,
  ResourcesNotProvisioned,
  ReturnAddressInvalid,
  serializeError,
  Transport,
  TransportDeadLetters,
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
  MessageAttributes
} from '@node-ts/bus-messages'
import { assertMessageSendable } from './assert-sendable'
import { MAX_DELAY_MS } from './delivery'
import { GooglePubSubReplyFailed, GooglePubSubSettingInvalid } from './error'
import { GooglePubSubClients, PubSubClient } from './google-pubsub-clients'
import { GooglePubSubDeadLetters } from './google-pubsub-dead-letters'
import { GooglePubSubMessage } from './google-pubsub-message'
import { GooglePubSubProvisioner } from './google-pubsub-provisioner'
import { GooglePubSubPruner } from './google-pubsub-pruner'
import {
  GooglePubSubPublisher,
  PUBLISH_TIMEOUT_MS
} from './google-pubsub-publisher'
import { GooglePubSubReceiver, ReceivedMessage } from './google-pubsub-receiver'
import { GooglePubSubSettler } from './google-pubsub-settler'
import {
  GooglePubSubTopology,
  MAX_RETENTION_SECONDS,
  TRANSPORT_NAME
} from './google-pubsub-topology'
import { GooglePubSubTransportConfiguration } from './google-pubsub-transport-configuration'
import {
  NativeAttributes,
  splitAttributes,
  toMessageAttributes,
  toNativeAttributes
} from './message-attributes'
import { MessageLeases } from './message-leases'
import { codeOfStatus, hasCode, nameOfCode, StatusCode } from './pubsub-error'
import {
  resolveTopicName as defaultResolveTopicName,
  isQueueAddress,
  ResourceNames
} from './resource-names'

const DEFAULT_ACK_DEADLINE_SECONDS = 30
const MIN_ACK_DEADLINE_SECONDS = 10
const MIN_EMULATOR_ACK_DEADLINE_SECONDS = 1
const MAX_ACK_DEADLINE_SECONDS = 600
const DEFAULT_RETENTION_SECONDS = 604_800
const MIN_RETENTION_SECONDS = 600

const assertInRange = (
  setting: string,
  value: number,
  minimum: number,
  maximum: number
): void => {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new GooglePubSubSettingInvalid(setting, value, minimum, maximum)
  }
}

/**
 * A transport for Google Cloud Pub/Sub. Each message goes through a topic of its own, with a subscription for each service
 * that handles it. A service also has a queue, which is a topic with one subscription, for replies and retries.
 * @example
 * const bus = Bus.configure()
 *   .withTransport(new GooglePubSubTransport({ queueName: 'order-booking-service' }))
 *   .withHandler(placeOrderHandler)
 *   .build()
 */
export class GooglePubSubTransport implements Transport<GooglePubSubMessage> {
  readonly endpointName: string
  readonly hasMessageTopics = true
  readonly deadLetters: TransportDeadLetters
  private readonly clients: GooglePubSubClients
  private readonly names: ResourceNames
  private readonly topology: GooglePubSubTopology
  private readonly publisher: GooglePubSubPublisher
  private readonly configuredLeaseMs: Milliseconds
  private readonly retentionMs: Milliseconds
  private coreDependencies: CoreDependencies
  private logger: Logger
  private provisioner: GooglePubSubProvisioner
  private settler: GooglePubSubSettler
  private receiver: GooglePubSubReceiver
  private reportUnreadableMessage: TransportInitializationOptions['reportUnreadableMessage']
  /**
   * The paths of the subscriptions to receive from, with that of the queue first, once `initialize()` has worked them out
   */
  private subscriptions: string[] = []
  /**
   * Whether the bus provisioned at startup, so that the topic of a message that wasn't provisioned is created as it's sent
   */
  private autoProvision = false

  /**
   * @param configuration the names of the queue and topics, and how messages are held
   * @param pubsub a client to connect with, for credentials other than the default ones, or another endpoint. The transport
   * makes connections of its own with its settings, and doesn't close it.
   * @throws GooglePubSubSettingInvalid if a setting isn't one that Pub/Sub allows
   */
  constructor(
    configuration: GooglePubSubTransportConfiguration,
    pubsub?: PubSubClient
  ) {
    const {
      queueName,
      deadLetterQueueName = DEFAULT_DEAD_LETTER_QUEUE_NAME,
      projectId,
      ackDeadlineSeconds = DEFAULT_ACK_DEADLINE_SECONDS,
      messageRetentionSeconds = DEFAULT_RETENTION_SECONDS,
      resolveTopicName = defaultResolveTopicName
    } = configuration
    this.endpointName = queueName
    this.clients = new GooglePubSubClients(projectId, pubsub)
    assertInRange(
      'ackDeadlineSeconds',
      ackDeadlineSeconds,
      this.clients.isEmulator
        ? MIN_EMULATOR_ACK_DEADLINE_SECONDS
        : MIN_ACK_DEADLINE_SECONDS,
      MAX_ACK_DEADLINE_SECONDS
    )
    assertInRange(
      'messageRetentionSeconds',
      messageRetentionSeconds,
      MIN_RETENTION_SECONDS,
      MAX_RETENTION_SECONDS
    )
    this.configuredLeaseMs = ackDeadlineSeconds * 1_000
    this.retentionMs = messageRetentionSeconds * 1_000
    this.names = new ResourceNames(
      queueName,
      deadLetterQueueName,
      resolveTopicName,
      () => this.clients.projectId
    )
    this.topology = new GooglePubSubTopology(
      this.names,
      ackDeadlineSeconds,
      messageRetentionSeconds
    )
    this.publisher = new GooglePubSubPublisher(this.clients)
    this.deadLetters = new GooglePubSubDeadLetters(
      this.clients,
      this.publisher,
      this.names,
      queueName,
      () => this.logger
    )
  }

  prepare(coreDependencies: CoreDependencies): void {
    this.coreDependencies = coreDependencies
    this.logger = coreDependencies.loggerFactory(
      '@node-ts/bus-google-pubsub:google-pubsub-transport'
    )
    this.provisioner = new GooglePubSubProvisioner(this.clients, this.logger)
    this.settler = new GooglePubSubSettler(
      this.clients,
      this.publisher,
      this.names,
      new MessageLeases(this.configuredLeaseMs),
      this.logger
    )
    this.receiver = new GooglePubSubReceiver(
      this.clients,
      this.settler,
      this.logger,
      this.retentionMs
    )
  }

  /**
   * The topic of the service's queue, such as `projects/shop/topics/billing.queue`, which a service in another project can
   * also reply to. It's only known once the project is.
   */
  get returnAddress(): string | undefined {
    return this.clients.hasProject ? this.names.queueTopic : undefined
  }

  /**
   * How long Pub/Sub holds a message for the service, which is the shortest time of its subscriptions
   */
  get leaseMs(): Milliseconds {
    return this.settler.leases.leaseMs
  }

  /**
   * Reads the credentials. It connects when it makes its first request.
   * @throws GooglePubSubCredentialsMissing if Google's client finds none
   * @throws GooglePubSubProjectMissing if nothing says what the project is
   */
  async connect(): Promise<void> {
    await this.clients.connect()
  }

  /**
   * Says whether Pub/Sub answers the polls for messages, and whether the queues that failed messages are copied to can keep
   * them. It's `unknown` on a bus that isn't started or only sends.
   */
  connectionHealth(): ConnectionHealth {
    const health = this.receiver?.health ?? { status: 'unknown' }
    return health.status === 'up' ? (this.settler.health ?? health) : health
  }

  /**
   * Waits for the requests in progress, then closes the connections. A client that was passed to the constructor is left open.
   * @param options once its signal is aborted, every request rejects and the connections are closed at once
   */
  async dispose(options?: DisposeOptions): Promise<void> {
    this.receiver?.halt()
    this.settler?.stop()
    let destroyed: Promise<void> | undefined
    await closeOrDestroy(
      async () => {
        await this.settler?.flush()
        await this.clients.close()
      },
      () => {
        destroyed = this.clients.destroy()
      },
      options?.signal
    )
    await destroyed
  }

  /**
   * Begins to receive from the subscriptions of the service
   */
  async start(): Promise<void> {
    if (this.subscriptions.length) {
      await this.receiver.start(this.subscriptions)
      this.settler.start()
    }
  }

  /**
   * Ends the polls, and puts back the messages that weren't read yet. Messages being handled can still be settled, and each then
   * waits until Pub/Sub has confirmed it.
   */
  async stop(): Promise<void> {
    this.settler.stop()
    await this.receiver.stop()
    await this.settler.flush()
  }

  /**
   * Checks, unless `verifyResources` is off or the bus only sends, that the subscriptions of the service and its dead letter
   * queue exist and can be used. It creates nothing.
   * @throws ResourcesNotProvisioned naming each one that doesn't, or that's attached to another topic
   */
  async initialize(options: TransportInitializationOptions): Promise<void> {
    this.reportUnreadableMessage = options.reportUnreadableMessage
    this.autoProvision = options.autoProvision
    const resources = this.topology.plan(options)
    this.warnOfSharedTopics()
    if (options.sendOnly) {
      return
    }
    if (options.verifyResources) {
      this.settler.leases.leaseMs =
        (await this.provisioner.check(resources)) * 1_000
    }
    this.subscriptions = [
      this.names.queueSubscription,
      ...resources.subscriptions.map(({ name }) => name)
    ]
  }

  /**
   * Finds which messages have no topic, which needs `roles/pubsub.viewer` on each
   * @throws GooglePubSubTopicCheckRefused if the service isn't allowed to look at a topic
   */
  async findMissingMessageTopics(messageNames: string[]): Promise<string[]> {
    return this.provisioner.findMissingTopics([
      ...new Set(messageNames.map(name => this.names.topicOf(name)))
    ])
  }

  /**
   * Creates a topic for each message, and unless the bus only sends, the dead letter queue, the service's queue and its
   * subscription to each message it handles. The settings of a subscription that exists are updated when they differ.
   *
   * It needs `roles/pubsub.editor`. It gives nobody a role: the plan has those the service and Google's own account need.
   * @throws SubscriptionNotUsable if a subscription exists with a setting that can't be changed
   */
  async provision(
    options: TransportProvisionOptions
  ): Promise<ProvisioningPlan> {
    const resources = this.topology.plan(options)
    this.warnOfSharedTopics()
    if (!options.dryRun) {
      await this.provisioner.provision(resources)
    }
    return this.topology.toProvisioningPlan(resources, options)
  }

  /**
   * Finds the subscriptions of the service's queue to messages it no longer handles, and with `apply` deletes them. The messages
   * in them are lost. It needs `roles/pubsub.editor` on the project.
   * @throws PruneResourcesMissing if a subscription in `keep` is missing, or one the bus needs is and `allowMissing` isn't
   * set
   */
  async prune(options: TransportPruneOptions): Promise<PruningPlan> {
    return new GooglePubSubPruner(this.clients, this.names, this.logger).prune(
      this.topology.plan({ ...options, sendOnly: false }),
      options
    )
  }

  /**
   * Checks that Pub/Sub accepts a message before the bus buffers, stores or sends it
   * @throws TransportHeaderReserved if a header has a name that the transport or Pub/Sub uses
   * @throws MessageNotSendable if the message has over 88 attributes, with one for each 1,024 bytes of a value, or is over
   * 9.98 MB, or a header has a name that's empty or over 256 bytes
   */
  assertSendable({
    message,
    attributes,
    headers
  }: TransportOutgoingMessage): void {
    this.toNative(message, attributes, headers)
  }

  /**
   * Publishes an event to its topic
   * @throws TransportHeaderReserved, MessageNotSendable as `assertSendable()` does
   * @throws ResourcesNotProvisioned if the topic doesn't exist
   */
  async publish<TEvent extends Event>(
    event: TEvent,
    messageAttributes?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void> {
    await this.publishToTopic(event, messageAttributes, sendOptions)
  }

  /**
   * Sends a command to its topic
   * @throws TransportHeaderReserved, MessageNotSendable as `assertSendable()` does
   * @throws ResourcesNotProvisioned if the topic doesn't exist
   */
  async send<TCommand extends Command>(
    command: TCommand,
    messageAttributes?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void> {
    await this.publishToTopic(command, messageAttributes, sendOptions)
  }

  /**
   * Checks that a return address is the topic of a queue, in any project
   * @throws ReturnAddressInvalid if it's anything else, such as the topic of a message
   */
  resolveReturnAddress(address: string): string {
    if (!isQueueAddress(address)) {
      throw new ReturnAddressInvalid(
        TRANSPORT_NAME,
        'It sends replies to the topic of a queue, such as projects/my-project/topics/billing.queue. Check that the sender of that message uses GooglePubSubTransport too, or sets that as its replyTo.'
      )
    }
    return address
  }

  /**
   * Sends a message straight to the queue at a return address, which can be in another project
   * @throws ReturnAddressInvalid if it isn't the topic of a queue
   * @throws EndpointNotFound if the topic doesn't exist
   * @throws GooglePubSubReplyFailed if Pub/Sub refuses it for another reason, such as a missing role
   */
  async sendToAddress(
    address: string,
    message: Message,
    messageAttributes?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void> {
    const topic = this.resolveReturnAddress(address)
    try {
      await this.publishTo(topic, message, messageAttributes, sendOptions)
    } catch (error) {
      throw withoutAddress(error)
    }
  }

  /**
   * Waits for the next message. One that can't be read is dead-lettered, and `undefined` is returned, as it is once the
   * transport stops.
   */
  async readNextMessage(): Promise<
    TransportMessage<GooglePubSubMessage> | undefined
  > {
    const received = await this.receiver.next()
    if (!received) {
      return undefined
    }
    try {
      return this.toTransportMessage(received)
    } catch (error) {
      await this.deadLetterUnreadable(received, error)
      return undefined
    }
  }

  /**
   * Acknowledges a message. While the transport receives, it doesn't wait for Pub/Sub's answer, unless many are missing: if that
   * fails, an error is logged and Pub/Sub delivers the message again.
   */
  async deleteMessage({
    raw
  }: TransportMessage<GooglePubSubMessage>): Promise<void> {
    await this.settler.delete(raw)
  }

  /**
   * Puts a copy of a message in the service's queue, to be handled after `delay` with one more failed attempt, then acknowledges
   * the message once the copy was certainly kept
   * @throws MessageNotSendable if Pub/Sub would refuse the copy, such as when another sender gave the message 100 attributes
   * @throws GooglePubSubLeaseEnded if the message may have been delivered again, so that a copy would make two of it
   * @throws ResourcesNotProvisioned if the queue's subscription is missing, so that Pub/Sub would drop the copy
   */
  async returnMessage(
    {
      raw,
      domainMessage,
      failedAttempts
    }: TransportMessage<GooglePubSubMessage>,
    delay: Milliseconds
  ): Promise<void> {
    await this.settler.putBack(raw, domainMessage.$name, {
      failedAttempts: failedAttempts + 1,
      abandonedDeliveries: 0,
      dueAt: toDueAt(delay)
    })
  }

  /**
   * Puts a copy of a message in the service's queue, to be delivered after `delay` with the same counts. It waits until the
   * message is gone, since what's handled next may stop the process, and would count against this one too.
   * @throws GooglePubSubLeaseEnded, ResourcesNotProvisioned as `returnMessage()` does
   */
  async setAside(
    {
      raw,
      domainMessage,
      failedAttempts,
      abandonedDeliveries = 0
    }: TransportMessage<GooglePubSubMessage>,
    delay: Milliseconds
  ): Promise<void> {
    await this.settler.putBack(
      raw,
      domainMessage.$name,
      { failedAttempts, abandonedDeliveries, dueAt: toDueAt(delay) },
      { isLast: true }
    )
  }

  /**
   * Copies a message to the dead letter queue, with its failure in a `bus-failure` attribute, then acknowledges it once the copy
   * was certainly kept
   * @throws GooglePubSubLeaseEnded, ResourcesNotProvisioned as `returnMessage()` does, the latter if the dead letter queue's
   * subscription is missing
   */
  async fail(
    { raw, domainMessage }: TransportMessage<GooglePubSubMessage>,
    failure: MessageFailure
  ): Promise<void> {
    await this.settler.deadLetter(raw, domainMessage.$name, failure)
  }

  /**
   * Has Pub/Sub hold a message for another `leaseMs`. Pub/Sub answers the same if it has already delivered the message again,
   * unless the subscription has exactly-once delivery.
   */
  async renewLease({
    raw
  }: TransportMessage<GooglePubSubMessage>): Promise<boolean> {
    return this.settler.renew(raw)
  }

  private warnOfSharedTopics(): void {
    this.names.sharedTopics().forEach(({ topic, messageNames }) => {
      this.logger.warn(
        'resolveTopicName gives several messages the same topic, so a service that handles one of them receives all of them',
        { topic, messages: messageNames }
      )
    })
  }

  private toTransportMessage({
    message,
    delivery: { failedAttempts, abandonedDeliveries }
  }: ReceivedMessage): TransportMessage<GooglePubSubMessage> {
    return {
      id: message.id,
      raw: message,
      domainMessage: this.coreDependencies.messageSerializer.deserialize(
        message.data.toString('utf8')
      ),
      attributes: toMessageAttributes(message.attributes),
      failedAttempts,
      ...(abandonedDeliveries === undefined ? {} : { abandonedDeliveries })
    }
  }

  private async deadLetterUnreadable(
    { message, delivery }: ReceivedMessage,
    error: unknown
  ): Promise<void> {
    const { messageId } = message.attributes
    // Reading it fails the same way on every delivery
    this.logger.warn(
      'Could not read a message. It will be sent to the dead letter queue.',
      { messageId, error: serializeError(error) }
    )
    const failure = createMessageFailure(error, {
      failedAttempts: delivery.failedAttempts + 1,
      endpoint: this.endpointName,
      messageId
    })
    const deadLettered = this.settler.deadLetter(
      message,
      'a message that could not be read',
      failure
    )
    this.reportUnreadableMessage?.(failure, deadLettered)
    await deadLettered
  }

  private async publishToTopic(
    message: Message,
    messageAttributes?: MessageAttributes,
    sendOptions: TransportSendOptions = {}
  ): Promise<void> {
    const topic = this.names.topicOf(message.$name)
    const { timeoutMs } = sendOptions
    const startedAt = performance.now()
    if (this.autoProvision) {
      await this.provisioner.createTopicOnce(topic, timeoutMs)
    }
    try {
      await this.publishTo(topic, message, messageAttributes, {
        ...sendOptions,
        // The bus' limit is on both
        ...(timeoutMs === undefined
          ? {}
          : { timeoutMs: timeoutMs - (performance.now() - startedAt) })
      })
    } catch (error) {
      throw hasCode(error, StatusCode.NotFound)
        ? new ResourcesNotProvisioned(
            TRANSPORT_NAME,
            [`Pub/Sub topic ${topic}`],
            message.$name,
            { cause: error }
          )
        : error
    }
  }

  private async publishTo(
    topic: string,
    message: Message,
    messageAttributes: MessageAttributes = {
      attributes: {},
      stickyAttributes: {}
    },
    { headers = {}, timeoutMs = PUBLISH_TIMEOUT_MS }: TransportSendOptions = {}
  ): Promise<void> {
    const { data, attributes } = this.toNative(
      message,
      messageAttributes,
      headers
    )
    this.logger.debug('Publishing message to Pub/Sub', {
      messageName: message.$name,
      messageId: messageAttributes.messageId
    })
    await this.publisher.publish({
      topic,
      messageName: message.$name,
      data,
      attributes,
      timeoutMs
    })
  }

  /**
   * Writes a message as Pub/Sub has it, once it's certain that it can be sent
   */
  private toNative(
    message: Message,
    messageAttributes: MessageAttributes,
    headers: TransportHeaders
  ): { data: Buffer; attributes: NativeAttributes } {
    const attributes = toNativeAttributes(messageAttributes, headers)
    const data = Buffer.from(
      this.coreDependencies.messageSerializer.serialize(message),
      'utf8'
    )
    assertMessageSendable(message.$name, data, splitAttributes(attributes))
    return { data, attributes }
  }
}

const toDueAt = (delay: Milliseconds): number | undefined =>
  delay > 0 ? Date.now() + Math.min(Math.ceil(delay), MAX_DELAY_MS) : undefined

/**
 * Replaces an error of Pub/Sub about a reply, whose text can name the address, which is up to the sender of the request
 */
const withoutAddress = (error: unknown): unknown => {
  if (error instanceof MessageNotSendable) {
    return error.cause === undefined
      ? error
      : new MessageNotSendable(
          error.messageName,
          error.transportName,
          error.problem
        )
  }
  const code = codeOfStatus(error)
  if (code === undefined) {
    return error
  }
  return code === StatusCode.NotFound
    ? new EndpointNotFound(TRANSPORT_NAME)
    : new GooglePubSubReplyFailed(nameOfCode(error)!, code)
}
