import {
  ServiceBusAdministrationClient,
  ServiceBusClient,
  ServiceBusMessage,
  ServiceBusReceivedMessage,
  ServiceBusReceiver,
  ServiceBusSender
} from '@azure/service-bus'
import {
  CoreDependencies,
  createMessageFailure,
  EndpointNotFound,
  FAILURE_HEADER,
  Logger,
  MessageFailure,
  MessageNotSendable,
  Milliseconds,
  ProvisioningPlan,
  ResourcesNotProvisioned,
  serializeError,
  toFailureHeader,
  Transport,
  TransportConnectionOptions,
  TransportHeaders,
  TransportInitializationOptions,
  TransportMessage,
  TransportOutgoingMessage,
  TransportProvisionOptions,
  TransportSendOptions
} from '@node-ts/bus-core'
import {
  Command,
  Event,
  Message,
  MessageAttributes
} from '@node-ts/bus-messages'
import { EventEmitter } from 'node:events'
import { assertPropertiesSendable } from './assert-sendable'
import { attemptsWithin } from './attempts-within'
import { AzureServiceBusClients } from './azure-service-bus-clients'
import { AzureServiceBusProvisioner } from './azure-service-bus-provisioner'
import {
  AzureServiceBusTopology,
  TRANSPORT_NAME
} from './azure-service-bus-topology'
import { AzureServiceBusTransportConfiguration } from './azure-service-bus-transport-configuration'
import { isEntityMissing, isMessageTooLarge, lastError } from './client-error'
import {
  AzureServiceBusMessageTooLarge,
  AzureServiceBusOperationTimedOut
} from './error'
import {
  limitFailure,
  MAX_FAILURE_BYTES,
  roomForFailure
} from './limit-failure'
import {
  convertProperties,
  FAILED_ATTEMPTS_PROPERTY,
  MESSAGE_ID_PROPERTY,
  toApplicationProperties,
  toFailedAttempts,
  toMessageAttributes
} from './message-properties'
import { MAX_PROPERTIES_BYTES, sizeInAmqp } from './size-in-amqp'
import {
  closeWithinLimit,
  OPERATION_TIMEOUT_MS,
  withTimeLimit
} from './with-time-limit'

const DEFAULT_MAX_AUTO_LOCK_RENEWAL_DURATION_MS: Milliseconds = 5 * 60 * 1000
const CONTENT_TYPE = 'application/json'

/**
 * What a retry copy's native message id ends with: the sequence number of the message it copies, and the attempt
 * it's for
 */
const RETRY_MESSAGE_ID_SUFFIX = /:\d+:\d+$/
/**
 * The most characters Service Bus allows in a native message id
 */
const MAX_MESSAGE_ID_LENGTH = 128

/**
 * The most bytes the properties of a retry copy can take, which leaves 256 for those Service Bus sets itself
 */
const MAX_RETRY_PROPERTIES_BYTES = MAX_PROPERTIES_BYTES - 256

enum ReceivedEvent {
  Received = 'received',
  Stopped = 'stopped'
}

/**
 * Writes the attributes and native headers of a message being sent as application properties and native fields
 * @throws TransportHeaderReserved if a header has a name the transport writes itself
 * @throws MessageNotSendable if Service Bus would refuse them
 */
const toSendableProperties = (
  messageName: string,
  messageAttributes: MessageAttributes,
  headers: TransportHeaders
): Omit<ServiceBusMessage, 'body'> => {
  const { messageId, correlationId, replyTo } = messageAttributes
  const properties = {
    applicationProperties: toApplicationProperties(messageAttributes, headers),
    ...(messageId ? { messageId } : {}),
    ...(correlationId ? { correlationId } : {}),
    ...(replyTo ? { replyTo } : {})
  }
  assertPropertiesSendable(messageName, properties)
  return properties
}

/**
 * A transport that sends each message to a Service Bus topic named after it, and receives from a queue per service,
 * which a subscription on each topic it handles forwards into. Retries are scheduled copies of the message, and
 * dead-lettered messages are forwarded to a shared dead letter queue.
 * @example
 * const transport = new AzureServiceBusTransport({
 *   connectionString: process.env.SERVICE_BUS_CONNECTION_STRING,
 *   queueName: 'order-booking-service'
 * })
 */
export class AzureServiceBusTransport implements Transport<ServiceBusReceivedMessage> {
  /**
   * Each message goes through a topic of its own
   */
  readonly hasMessageTopics = true

  /**
   * The name of the service queue, from `queueName`. It's the return address replies are sent to, in the same
   * namespace.
   */
  readonly endpointName: string

  private coreDependencies: CoreDependencies
  private logger: Logger
  private readonly clients: AzureServiceBusClients
  private readonly topology: AzureServiceBusTopology
  private provisioner: AzureServiceBusProvisioner
  private concurrency = 1
  private receiver: ServiceBusReceiver | undefined
  private subscription: { close(): Promise<void> } | undefined
  private readonly senders = new Map<string, ServiceBusSender>()
  private isStarted = false
  /**
   * Messages Service Bus has delivered that `readNextMessage()` hasn't returned yet
   */
  private readonly receivedMessages: ServiceBusReceivedMessage[] = []
  private readonly receivedEvents = new EventEmitter()
  /**
   * Releases the handler callback holding each message the current receiver delivered, once the message is settled
   */
  private readonly settlements = new Map<
    ServiceBusReceivedMessage,
    () => void
  >()
  /**
   * Callbacks of settled messages that weren't released, so the client didn't ask for more messages (see `release`)
   */
  private readonly heldCallbacks: (() => void)[] = []
  /**
   * Resolves once the last settlement given to the client has been sent (see `settlementTurn`)
   */
  private lastSettlementTurn: Promise<void> = Promise.resolve()
  /**
   * Whether the bus provisioned at startup, so the topic of a message that wasn't provisioned is created as it's sent
   */
  private autoProvision = false

  /**
   * An Azure Service Bus transport adapter for @node-ts/bus
   * @param configuration how to connect, the queue names and the receive settings
   * @param client a client to use instead of one created from the configuration, such as one shared by several
   * transports. The transport doesn't close a client it's given.
   * @param administrationClient an administration client for `provision()` and `verifySubscriptions`, such as one
   * pointed at the Service Bus emulator's management port
   */
  constructor(
    private readonly configuration: AzureServiceBusTransportConfiguration,
    client?: ServiceBusClient,
    administrationClient?: ServiceBusAdministrationClient
  ) {
    this.endpointName = configuration.queueName
    this.clients = new AzureServiceBusClients(
      configuration,
      client,
      administrationClient
    )
    this.topology = new AzureServiceBusTopology(configuration)
    // Each waiting read listens for both events, and the bus reads `concurrency` messages at once
    this.receivedEvents.setMaxListeners(0)
  }

  prepare(coreDependencies: CoreDependencies): void {
    this.coreDependencies = coreDependencies
    this.logger = coreDependencies.loggerFactory(
      '@node-ts/bus-azure-service-bus:azure-service-bus-transport'
    )
    this.provisioner = new AzureServiceBusProvisioner(
      this.clients,
      this.topology,
      this.configuration,
      this.logger
    )
  }

  /**
   * Creates the client, unless one was passed to the constructor. Service Bus clients connect on first use.
   * @param options how many messages the bus handles at once, which is how many the transport receives at once
   * @throws AzureServiceBusConnectionNotConfigured if there's no way to create the client
   */
  async connect(options: TransportConnectionOptions): Promise<void> {
    this.concurrency = options.concurrency
    this.clients.getClient()
  }

  /**
   * Closes the receiver and senders, and the client if the transport created it. If Service Bus can't be reached it
   * gives up after 20 seconds.
   */
  async dispose(): Promise<void> {
    // Settled messages have released their callbacks, so this only frees callbacks of messages that weren't settled
    this.releaseAll()
    await Promise.all(
      [this.receiver, ...this.senders.values()].map(async link =>
        closeWithinLimit('close the link', link, this.logger)
      )
    )
    this.receiver = undefined
    this.subscription = undefined
    this.senders.clear()
    await this.clients.close(this.logger)
  }

  /**
   * Starts receiving from the service queue, `concurrency` messages at a time, in peek-lock mode with the locks renewed
   * while the messages are handled
   */
  async start(): Promise<void> {
    // A restarted bus would otherwise leave the previous receiver's link open. Messages it delivered that are still
    // being handled settle by their lock tokens, which doesn't need the receiver they came from.
    // They don't use up the new receiver's concurrency either.
    this.releaseAll()
    await this.receiver?.close()
    this.isStarted = true
    this.receiver = this.clients.getClient().createReceiver(this.endpointName, {
      receiveMode: 'peekLock',
      maxAutoLockRenewalDurationInMs:
        this.configuration.maxAutoLockRenewalDurationInMs ??
        DEFAULT_MAX_AUTO_LOCK_RENEWAL_DURATION_MS,
      // The body is the serialized message, which the bus' serializer reads
      skipParsingBodyAsJson: true,
      // Converting dates also turns the bytes of a uuid or 64-bit integer into an object, losing its type. The
      // transport converts dates itself.
      skipConvertingDate: true
    })
    this.subscription = this.receiver.subscribe(
      {
        processMessage: async message => this.holdUntilSettled(message),
        processError: async ({ error, errorSource, entityPath }) => {
          this.logger.error('Error receiving from Service Bus', {
            errorSource,
            entityPath,
            error: serializeError(error)
          })
        }
      },
      { autoCompleteMessages: false, maxConcurrentCalls: this.concurrency }
    )
  }

  /**
   * Stops receiving, releases any reads still waiting, and abandons messages that were delivered but not read, so
   * Service Bus delivers them again straight away. Messages being handled are still settled, through the receiver,
   * which stays open until `dispose()`. If Service Bus can't be reached it gives up after 30 seconds, and the
   * messages are delivered again once their locks expire.
   */
  async stop(): Promise<void> {
    this.isStarted = false
    this.receivedEvents.emit(ReceivedEvent.Stopped)
    await closeWithinLimit('stop receiving', this.subscription, this.logger)
    const unread = this.receivedMessages.splice(0)
    await Promise.all(
      unread.map(async message =>
        this.settle(message, 'abandoned', async () =>
          this.abandon(message)
        ).catch(error =>
          this.logger.warn(
            "Couldn't abandon a message that wasn't handled before the transport stopped. It's delivered again once its lock expires.",
            { messageId: message.messageId, error: serializeError(error) }
          )
        )
      )
    )
  }

  /**
   * Checks, unless `verifyResources` is off or the transport only sends, that the service queue exists, with a peek
   * that only needs the Listen right. With `verifySubscriptions`, it also checks the dead letter queue and the
   * subscription on each topic the service handles, through the administration client. It creates nothing.
   * @param options the messages the bus handles and sends, and whether to check its resources
   * @throws ResourcesNotProvisioned if a queue, topic or subscription doesn't exist
   */
  async initialize(options: TransportInitializationOptions): Promise<void> {
    this.autoProvision = options.autoProvision
    if (!options.verifyResources || options.sendOnly) {
      return
    }
    await this.provisioner.check(options)
  }

  /**
   * Creates a topic for each message, and unless the transport only sends, the dead letter queue, the service queue
   * (forwarding its dead letters to the dead letter queue) and a subscription on each topic the service handles that
   * forwards into the service queue, including the topics of custom handlers, which it doesn't create. An entity that
   * exists is left as it is, except that the settings the transport relies on are updated when they differ.
   *
   * It needs the Manage right, or the Azure Service Bus Data Owner role, and fails on the Basic tier.
   * @param options the messages the bus handles and sends, and whether it's a dry run, which makes no calls
   * @returns the topics, queues and subscriptions, and the Azure role assignments the transport needs at runtime
   * @throws AzureServiceBusTierNotSupported if the namespace is on the Basic tier
   */
  async provision(
    options: TransportProvisionOptions
  ): Promise<ProvisioningPlan> {
    return this.provisioner.provision(options)
  }

  /**
   * Checks Service Bus accepts a message's attributes and headers before the bus buffers, stores or sends it
   * @param outgoing the message that will be sent, with its attributes and headers
   * @throws TransportHeaderReserved if a header is named `messageId`, `sentAt`, `failedAttempts`, `bus-failure`,
   * `DeadLetterReason` or `DeadLetterErrorDescription`, or starts with `attributes.` or `stickyAttributes.`
   * @throws MessageNotSendable if an attribute or header is text over 32,767 bytes, a whole number that doesn't fit in
   * 64 bits, or an object or array, all of them are over 57,344 bytes, or the `messageId` is over 128 characters
   */
  assertSendable({
    message,
    attributes,
    headers
  }: TransportOutgoingMessage): void {
    toSendableProperties(message.$name, attributes, headers)
  }

  /**
   * Publishes an event to its topic
   * @param event the event to publish
   * @param messageAttributes the attributes to publish it with. `messageId`, `correlationId` and `replyTo` are native
   * fields, and the rest are application properties.
   * @param sendOptions native headers from outgoing middleware, each written as an application property under its own
   * name
   * @throws TransportHeaderReserved if a header has a name the transport writes itself (see `assertSendable`)
   * @throws MessageNotSendable if its attributes or headers can't be sent (see `assertSendable`)
   * @throws ResourcesNotProvisioned if the topic doesn't exist
   * @throws AzureServiceBusMessageTooLarge if Service Bus rejects the message as too large
   */
  async publish<TEvent extends Event>(
    event: TEvent,
    messageAttributes?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void> {
    await this.publishMessage(event, messageAttributes, sendOptions)
  }

  /**
   * Sends a command to its topic
   * @param command the command to send
   * @param messageAttributes the attributes to send it with, written as for `publish`
   * @param sendOptions native headers from outgoing middleware, written as for `publish`
   * @throws TransportHeaderReserved if a header has a name the transport writes itself (see `assertSendable`)
   * @throws MessageNotSendable if its attributes or headers can't be sent (see `assertSendable`)
   * @throws ResourcesNotProvisioned if the topic doesn't exist
   * @throws AzureServiceBusMessageTooLarge if Service Bus rejects the message as too large
   */
  async send<TCommand extends Command>(
    command: TCommand,
    messageAttributes?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void> {
    await this.publishMessage(command, messageAttributes, sendOptions)
  }

  /**
   * Sends a message straight to the queue at a return address, in the same namespace, without sending it to its
   * topic, so only that queue receives it. The bus calls it for `ctx.reply()`. The sender needs the Send right on the
   * queue.
   * @param address the name of the queue, which is the `queueName` of the transport that reads it
   * @param message the command or event to send
   * @param messageAttributes the attributes to send it with, written as for `send`
   * @param sendOptions native headers from outgoing middleware, written as for `send`
   * @throws TransportHeaderReserved if a header has a name the transport writes itself (see `assertSendable`)
   * @throws MessageNotSendable if its attributes or headers can't be sent (see `assertSendable`)
   * @throws EndpointNotFound if Service Bus reports that the queue doesn't exist
   * @throws AzureServiceBusMessageTooLarge if Service Bus rejects the message as too large
   */
  async sendToAddress(
    address: string,
    message: Message,
    messageAttributes?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void> {
    try {
      await this.sendTo(address, message, messageAttributes, sendOptions)
    } catch (error) {
      if (isEntityMissing(error)) {
        throw new EndpointNotFound(address, TRANSPORT_NAME, error)
      }
      throw error
    }
  }

  /**
   * Waits for the next message Service Bus delivers. A message whose body can't be deserialized is dead-lettered,
   * and `undefined` is returned, as it is once the transport stops.
   */
  async readNextMessage(): Promise<
    TransportMessage<ServiceBusReceivedMessage> | undefined
  > {
    const message = await this.nextReceivedMessage()
    if (!message) {
      return undefined
    }
    try {
      convertProperties(message)
      return this.toTransportMessage(message)
    } catch (error) {
      // Parsing fails the same way on every delivery, so retrying can't help
      this.logger.warn(
        'Could not parse message. It will be sent to the dead letter queue',
        { messageId: message.messageId, error: serializeError(error) }
      )
      const messageId = message.applicationProperties?.[MESSAGE_ID_PROPERTY]
      await this.deadLetter(
        message,
        createMessageFailure(error, {
          failedAttempts: toFailedAttempts(message) + 1,
          endpoint: this.endpointName,
          messageId: typeof messageId === 'string' ? messageId : undefined
        })
      )
      return undefined
    }
  }

  /**
   * Completes a message, removing it from the service queue
   * @param message the message to remove
   */
  async deleteMessage(
    message: TransportMessage<ServiceBusReceivedMessage>
  ): Promise<void> {
    await this.settle(message.raw, 'completed', async () =>
      this.complete(message.raw)
    )
  }

  /**
   * Schedules a copy of a message on the service queue for `delay` from now, with one more failed attempt in its
   * `failedAttempts` property and its own native message id, then completes the original. The copy is scheduled
   * first, so if completing fails the message is handled again rather than lost. It's only scheduled once the
   * original's lock is renewed: Service Bus delivers a message whose lock is lost again, so a copy would add to it.
   * The copy of another sender's message can be too large, since it has `failedAttempts` too, and some types of property
   * take more bytes as the text they're read as.
   * @param message the message to return
   * @param delay how long until the copy can be received, in milliseconds
   * @throws MessageNotSendable if the copy is too large for Service Bus. The original isn't settled or released, so the
   * bus can dead-letter it with `fail()`.
   * @throws ServiceBusError if the lock can't be renewed, in which case there's no copy
   * @throws AzureServiceBusOperationTimedOut if Service Bus doesn't answer in time. If it was the copy it didn't accept,
   * the original is abandoned, so it's delivered again at once.
   */
  async returnMessage(
    message: TransportMessage<unknown>,
    delay: Milliseconds
  ): Promise<void> {
    const raw = message.raw as ServiceBusReceivedMessage
    const failedAttempts = message.failedAttempts + 1
    const copy = toRetryCopy(raw, failedAttempts, delay)
    assertRetryPropertiesFit(copy, message.domainMessage.$name)
    await this.settle(raw, 'returned', async () => {
      await this.renewLock(raw)
      try {
        await this.sendRetryCopy(copy, message.domainMessage.$name)
      } catch (error) {
        if (error instanceof AzureServiceBusOperationTimedOut) {
          // Service Bus is probably throttling. The client would renew the original's lock for 5 more minutes. An error
          // that comes at once isn't abandoned, or the message would soon reach `maxDeliveryCount`.
          await this.abandon(raw).catch(() => undefined)
        }
        throw error
      }
      await this.complete(raw)
    })
    this.logger.debug('Message returned to the queue', {
      messageId: copy.messageId,
      failedAttempts,
      delay
    })
  }

  /**
   * Sends a retry copy to the service queue, on the link of its sender. `scheduleMessages` would use the link that
   * renews every lock of the queue. Service Bus closes that link when it refuses a message as too large, and the client
   * then fails every request on it with the same error, whichever message was too large. On a sender's link it only
   * refuses that message.
   * @throws AzureServiceBusMessageTooLarge if Service Bus refuses it as too large
   */
  private async sendRetryCopy(
    copy: ServiceBusMessage,
    messageName: string
  ): Promise<void> {
    try {
      await withTimeLimit(
        'schedule the retry',
        OPERATION_TIMEOUT_MS,
        async abortSignal =>
          this.senderFor(this.endpointName).sendMessages(copy, { abortSignal })
      )
    } catch (error) {
      throw isMessageTooLarge(error)
        ? new AzureServiceBusMessageTooLarge(
            messageName,
            (copy.body as Buffer).length,
            error
          )
        : error
    }
  }

  /**
   * Dead-letters a message with Service Bus' own dead-lettering, with its failure metadata in a `bus-failure`
   * application property, and its `failedAttempts` reset, so a replayed message starts again. The failure is shortened
   * to 7,000 bytes, or to the room the message's own properties leave, and only logged if there's none. The service
   * queue forwards the message to the shared dead letter queue.
   * @param transportMessage the message to dead-letter
   * @param failure why and where it failed
   */
  async fail(
    transportMessage: TransportMessage<unknown>,
    failure: MessageFailure
  ): Promise<void> {
    await this.deadLetter(
      transportMessage.raw as ServiceBusReceivedMessage,
      failure
    )
  }

  private async deadLetter(
    message: ServiceBusReceivedMessage,
    failure: MessageFailure
  ): Promise<void> {
    // Service Bus refuses a dead letter whose properties are too large, and delivers the message again, for ever
    const limitedFailure = limitFailure(
      failure,
      Math.min(roomForFailure(message, this.endpointName), MAX_FAILURE_BYTES)
    )
    if (!limitedFailure) {
      this.logger.warn(
        `Dead-lettering a message without its ${FAILURE_HEADER}, since its own properties leave no room for it`,
        { messageName: message.subject, messageId: message.messageId, failure }
      )
    }
    // The rest of the message's properties are kept, so a failure from before it was replayed has to be replaced
    const failureHeader: Record<string, string> =
      limitedFailure || message.applicationProperties?.[FAILURE_HEADER]
        ? {
            [FAILURE_HEADER]: limitedFailure
              ? toFailureHeader(limitedFailure)
              : ''
          }
        : {}
    await this.settle(message, 'dead-lettered', async () =>
      this.disposeOf(message, 'dead-letter the message', async delivered =>
        this.receiver!.deadLetterMessage(delivered, {
          deadLetterReason: (limitedFailure ?? failure).error.name,
          deadLetterErrorDescription: limitedFailure?.error.message ?? '',
          ...failureHeader,
          [FAILED_ATTEMPTS_PROPERTY]: 0
        })
      )
    )
    this.logger.debug('Message dead-lettered', {
      messageId: message.messageId,
      deadLetterQueue: this.topology.deadLetterQueueName
    })
  }

  /**
   * Hands a delivered message to `readNextMessage()`, and holds the receiver's callback until the message is settled,
   * so Service Bus delivers at most `concurrency` messages at a time and keeps renewing their locks
   */
  private async holdUntilSettled(
    message: ServiceBusReceivedMessage
  ): Promise<void> {
    if (!this.isStarted) {
      await this.settlementTurn()
      await this.receiver?.abandonMessage(message).catch(() => undefined)
      return
    }
    const settled = new Promise<void>(resolve =>
      this.settlements.set(message, resolve)
    )
    this.receivedMessages.push(message)
    this.receivedEvents.emit(ReceivedEvent.Received)
    await settled
  }

  /**
   * Waits for a message to be delivered that's still locked to this service, or for the transport to stop
   */
  private async nextReceivedMessage(): Promise<
    ServiceBusReceivedMessage | undefined
  > {
    let message = await this.takeReceivedMessage()
    while (message && !(await this.isLocked(message))) {
      this.release(message)
      message = await this.takeReceivedMessage()
    }
    return message
  }

  /**
   * Checks a message's lock hasn't expired while it waited to be read. The client moves `lockedUntilUtc` on each time
   * it renews the lock. A lock that looks expired is renewed rather than given up on, since Service Bus sets the time
   * and this machine's clock may be ahead of it.
   * @returns false if the lock is lost, so Service Bus delivers the message again
   */
  private async isLocked(message: ServiceBusReceivedMessage): Promise<boolean> {
    if (!message.lockedUntilUtc || +message.lockedUntilUtc > Date.now()) {
      return true
    }
    try {
      await this.renewLock(message)
      return true
    } catch (error) {
      this.logger.warn(
        'Skipped a message whose lock expired before it was handled. Service Bus delivers it again.',
        { messageId: message.messageId, error: serializeError(error) }
      )
      return false
    }
  }

  /**
   * Takes the next delivered message, waiting for one unless the transport stops
   */
  private async takeReceivedMessage(): Promise<
    ServiceBusReceivedMessage | undefined
  > {
    const message = this.receivedMessages.shift()
    if (message || !this.isStarted) {
      return message
    }
    return new Promise(resolve => {
      const onReceived = () => {
        const received = this.receivedMessages.shift()
        if (received) {
          unsubscribe()
          resolve(received)
        }
      }
      const onStopped = () => {
        unsubscribe()
        resolve(undefined)
      }
      const unsubscribe = () => {
        this.receivedEvents.off(ReceivedEvent.Received, onReceived)
        this.receivedEvents.off(ReceivedEvent.Stopped, onStopped)
      }
      this.receivedEvents.on(ReceivedEvent.Received, onReceived)
      this.receivedEvents.on(ReceivedEvent.Stopped, onStopped)
    })
  }

  /**
   * Settles a message, then releases its receiver callback, whether or not settling succeeded. A message that's too
   * large to retry isn't released, since the bus dead-letters it next.
   */
  private async settle(
    message: ServiceBusReceivedMessage,
    outcome: string,
    settlement: () => Promise<void>
  ): Promise<void> {
    try {
      await settlement()
    } catch (settlementError) {
      const error = lastError(settlementError)
      if (error instanceof MessageNotSendable) {
        throw error
      }
      this.logger.warn('Could not settle message', {
        messageId: message.messageId,
        outcome,
        error: serializeError(error)
      })
      this.release(message)
      throw error
    }
    this.release(message)
  }

  private async complete(message: ServiceBusReceivedMessage): Promise<void> {
    await this.disposeOf(message, 'complete the message', async delivered =>
      this.receiver!.completeMessage(delivered)
    )
  }

  private async abandon(message: ServiceBusReceivedMessage): Promise<void> {
    await this.disposeOf(message, 'abandon the message', async delivered =>
      this.receiver!.abandonMessage(delivered)
    )
  }

  private async renewLock(message: ServiceBusReceivedMessage): Promise<void> {
    await withTimeLimit('renew the lock', OPERATION_TIMEOUT_MS, async () =>
      this.receiver!.renewMessageLock(message)
    )
  }

  /**
   * Completes, abandons or dead-letters a message on the link that delivered it, or by its lock token if that link
   * has closed, or closes before Service Bus answers.
   *
   * The client should choose between them itself, but after a reconnect it still finds its receiver under the old
   * link's name, sees it's open again, and waits for an answer on the old link that never comes. It uses the lock
   * token for a message with no link, so that's what it's given. Replacing the receiver would also work, but stops
   * the lock renewal of every other message being handled.
   */
  private async disposeOf(
    message: ServiceBusReceivedMessage,
    operation: string,
    dispose: (message: ServiceBusReceivedMessage) => Promise<void>
  ): Promise<void> {
    await this.settlementTurn()
    if (isLinkOpen(message)) {
      try {
        await withTimeLimit(operation, OPERATION_TIMEOUT_MS, async () =>
          dispose(message)
        )
        return
      } catch (error) {
        if (!(error instanceof AzureServiceBusOperationTimedOut)) {
          throw error
        }
      }
    }
    await withTimeLimit(operation, OPERATION_TIMEOUT_MS, async () =>
      dispose(withoutLink(message))
    )
  }

  /**
   * Waits for a turn of the event loop that no other message is settled in. The client sends the settlements of a turn
   * together, and gives two messages that were delivered one after the other the outcome of the first. So a message
   * that failed was completed, and lost, with the one before it, or one that was handled was dead-lettered with it.
   */
  private async settlementTurn(): Promise<void> {
    this.lastSettlementTurn = this.lastSettlementTurn.then(
      async () => new Promise<void>(resolve => setImmediate(resolve))
    )
    return this.lastSettlementTurn
  }

  /**
   * Releases a message's receiver callback, which makes the client ask for another message. Each time its link
   * reconnects, the client asks for `concurrency` more messages without counting the ones it's already holding, so
   * while there are more than that, the callback is held until the receiver closes, which restores the limit.
   */
  private release(message: ServiceBusReceivedMessage): void {
    const releaseCallback = this.settlements.get(message)
    const isOverLimit = this.settlements.size > this.concurrency
    this.settlements.delete(message)
    if (!releaseCallback) {
      return
    }
    if (isOverLimit) {
      this.heldCallbacks.push(releaseCallback)
    } else {
      releaseCallback()
    }
  }

  /**
   * Releases every callback of a receiver that's closing, which asks for no more messages
   */
  private releaseAll(): void {
    this.settlements.forEach(releaseCallback => releaseCallback())
    this.settlements.clear()
    this.heldCallbacks.splice(0).forEach(releaseCallback => releaseCallback())
  }

  private toTransportMessage(
    message: ServiceBusReceivedMessage
  ): TransportMessage<ServiceBusReceivedMessage> {
    const domainMessage = this.coreDependencies.messageSerializer.deserialize(
      bodyToString(message.body)
    )
    return {
      id: message.messageId?.toString(),
      raw: message,
      domainMessage,
      attributes: toMessageAttributes(message),
      failedAttempts: toFailedAttempts(message)
    }
  }

  private async publishMessage(
    message: Message,
    messageAttributes?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void> {
    const topicName = this.topology.resolveTopicName(message.$name)
    // Creating the topic counts towards the time limit too
    const abortSignal = attemptsWithin(sendOptions?.timeoutMs)
    if (this.autoProvision) {
      await this.provisioner.createTopicOnce(topicName)
    }
    try {
      await this.sendTo(
        topicName,
        message,
        messageAttributes,
        sendOptions,
        abortSignal
      )
    } catch (error) {
      if (isEntityMissing(error)) {
        throw new ResourcesNotProvisioned(TRANSPORT_NAME, [
          `Service Bus topic ${topicName}`
        ])
      }
      throw error
    }
  }

  /**
   * Sends a message to a topic or queue, with its attributes and headers
   */
  private async sendTo(
    entityName: string,
    message: Message,
    messageAttributes: MessageAttributes = {
      attributes: {},
      stickyAttributes: {}
    },
    sendOptions: TransportSendOptions = {},
    abortSignal = attemptsWithin(sendOptions.timeoutMs)
  ): Promise<void> {
    const properties = toSendableProperties(
      message.$name,
      messageAttributes,
      sendOptions.headers ?? {}
    )
    const body = Buffer.from(
      this.coreDependencies.messageSerializer.serialize(message),
      'utf8'
    )
    const serviceBusMessage: ServiceBusMessage = {
      body,
      contentType: CONTENT_TYPE,
      subject: message.$name,
      ...properties
    }
    this.logger.debug('Sending message to Service Bus', {
      entityName,
      messageName: message.$name,
      messageId: messageAttributes.messageId
    })
    try {
      await this.senderFor(entityName).sendMessages(serviceBusMessage, {
        abortSignal
      })
    } catch (error) {
      if (isMessageTooLarge(error)) {
        throw new AzureServiceBusMessageTooLarge(
          message.$name,
          body.length,
          error
        )
      }
      if (isEntityMissing(error)) {
        // Its link failed to attach, so a later send opens a new one, which works once the entity is created
        await this.closeSender(entityName)
      }
      throw error
    }
  }

  /**
   * Gets the sender for a topic or queue, which is created once and reused
   */
  private senderFor(entityName: string): ServiceBusSender {
    let sender = this.senders.get(entityName)
    if (!sender) {
      sender = this.clients.getClient().createSender(entityName)
      this.senders.set(entityName, sender)
    }
    return sender
  }

  private async closeSender(entityName: string): Promise<void> {
    const sender = this.senders.get(entityName)
    this.senders.delete(entityName)
    try {
      await sender?.close()
    } catch (error) {
      this.logger.debug('Could not close the sender of a missing entity', {
        entityName,
        error: serializeError(error)
      })
    }
  }
}

/**
 * Builds the copy of a message that `returnMessage` schedules: the same body, native fields and application
 * properties, with the new `failedAttempts`, and a native message id of the bus' message id, the original's sequence
 * number and the attempt. The sequence number is unique to each message on the queue, so duplicate detection doesn't
 * drop the copy, even when a replayed dead letter has the same attempts again.
 *
 * The original's `timeToLive` is left out. It limits how long a message waits to be received, which this one has
 * been, and Service Bus could otherwise drop the copy without a trace before the recoverability policy is done.
 */
const toRetryCopy = (
  message: ServiceBusReceivedMessage,
  failedAttempts: number,
  delay: Milliseconds
): ServiceBusMessage => {
  const busMessageId = message.applicationProperties?.[MESSAGE_ID_PROPERTY]
  const baseId =
    typeof busMessageId === 'string'
      ? busMessageId
      : String(message.messageId ?? '').replace(RETRY_MESSAGE_ID_SUFFIX, '')
  const suffix = `:${message.sequenceNumber}:${failedAttempts}`
  return {
    // As bytes, since the client would encode a string or an object as JSON again
    body: Buffer.from(bodyToString(message.body), 'utf8'),
    contentType: message.contentType,
    subject: message.subject,
    correlationId: message.correlationId,
    replyTo: message.replyTo,
    messageId: `${baseId.slice(0, MAX_MESSAGE_ID_LENGTH - suffix.length)}${suffix}`,
    applicationProperties: {
      ...message.applicationProperties,
      [FAILED_ATTEMPTS_PROPERTY]: failedAttempts
    },
    ...(delay > 0
      ? { scheduledEnqueueTimeUtc: new Date(Date.now() + delay) }
      : {})
  }
}

/**
 * Measures the properties of a retry copy. If they're only just too large, Service Bus accepts the scheduled copy, then
 * never delivers it, and keeps closing the queue's links.
 * @throws MessageNotSendable if Service Bus can't deliver a copy this large
 */
const assertRetryPropertiesFit = (
  copy: ServiceBusMessage,
  messageName: string
): void => {
  const size = sizeInAmqp({ ...copy, body: undefined })
  if (size > MAX_RETRY_PROPERTIES_BYTES) {
    throw new MessageNotSendable(
      messageName,
      TRANSPORT_NAME,
      `the properties of its retry take up to ${size} bytes, and the most is ${MAX_RETRY_PROPERTIES_BYTES}`
    )
  }
}

/**
 * Reads a message body as the string the serializer wrote: bytes as UTF-8, including those another sender split over
 * several AMQP data sections, a string as it is, and anything else, such as an object another sender wrote as an AMQP
 * value, as JSON
 */
const bodyToString = (body: unknown): string => {
  if (typeof body === 'string') {
    return body
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body).toString('utf8')
  }
  if (
    Array.isArray(body) &&
    body.length &&
    body.every(section => section instanceof Uint8Array)
  ) {
    return Buffer.concat(body).toString('utf8')
  }
  return JSON.stringify(body)
}

/**
 * What the client adds to a message it delivers, which its types leave out
 */
interface Delivered {
  delivery?: { link?: { is_open?: () => boolean } }
}

/**
 * Whether the link that delivered a message is still open. It closes for good when the connection drops, and the
 * client opens another.
 */
const isLinkOpen = (message: ServiceBusReceivedMessage): boolean =>
  (message as Delivered).delivery?.link?.is_open?.() ?? true

/**
 * The same message as if no link had delivered it, which the client settles by its lock token
 */
const withoutLink = (
  message: ServiceBusReceivedMessage
): ServiceBusReceivedMessage =>
  Object.create(message, {
    delivery: { value: {}, enumerable: true }
  }) as ServiceBusReceivedMessage
