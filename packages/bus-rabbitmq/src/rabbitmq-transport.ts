import {
  closeOrDestroy,
  ConnectionHealth,
  CoreDependencies,
  createMessageFailure,
  DEFAULT_DEAD_LETTER_QUEUE_NAME,
  DisposeOptions,
  Logger,
  MessageFailure,
  Milliseconds,
  ProvisioningPlan,
  PruningPlan,
  ResourcesNotProvisioned,
  serializeError,
  Transport,
  TransportConnectionOptions,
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
import { GetMessage, Message as RabbitMqMessage } from 'amqplib'
import { RabbitMqManagementUrlMissing } from './error'
import { openPublishChannel } from './open-publish-channel'
import { RabbitMqBindingPruner } from './rabbitmq-binding-pruner'
import { RabbitMqConnection } from './rabbitmq-connection'
import { RabbitMqConnectionRecoveryConfiguration } from './rabbitmq-connection-recovery-configuration'
import { RabbitMqConsumer } from './rabbitmq-consumer'
import { RabbitMqDeadLetterReader } from './rabbitmq-dead-letter-reader'
import { limitsOf, RabbitMqLimits } from './rabbitmq-limits'
import { RabbitMqManagementClient } from './rabbitmq-management-client'
import { RabbitMqMessageCopier } from './rabbitmq-message-copier'
import {
  DEFAULT_EXCHANGE,
  getFailedAttempts,
  toPublishOptions,
  toTransportMessage
} from './rabbitmq-message-format'
import { RabbitMqPublisher } from './rabbitmq-publisher'
import { RabbitMqServiceQueue } from './rabbitmq-service-queue'
import { RabbitMqTopologyDefinition } from './rabbitmq-topology'
import { RabbitMqTopologyKeeper } from './rabbitmq-topology-keeper'
import { RabbitMqTransportConfiguration } from './rabbitmq-transport-configuration'
import { StopPeriod } from './stop-period'

/**
 * How a `RabbitMqTransport` reconnects unless its `connectionRecovery` says otherwise. It never gives up.
 */
export const DEFAULT_CONNECTION_RECOVERY: Required<RabbitMqConnectionRecoveryConfiguration> =
  {
    enabled: true,
    initialDelay: 100,
    maxDelay: 30_000,
    factor: 2,
    jitter: 0.2,
    maxRetries: Infinity
  }

/**
 * A RabbitMQ transport adapter for @node-ts/bus.
 *
 * If the connection or channel to the broker is lost, the transport reconnects with backoff (see
 * `connectionRecovery` in `RabbitMqTransportConfiguration`), re-declares its topology if the bus provisioned at startup,
 * and resumes consuming. Messages that were received on the lost channel can no longer be acked, so the broker redelivers them.
 *
 * Messages are sent on a channel of their own, and each send resolves once the broker confirms it has the message. Sends
 * wait for a reconnect, and those that weren't confirmed before it are sent again (see `RabbitMqPublisher`).
 *
 * If the transport can't consume, such as when the service queue is deleted, it keeps trying until the queue exists, with
 * the same backoff but however many attempts it takes. Sending, and settling messages already received, carry on
 * meanwhile.
 */
export class RabbitMqTransport implements Transport<RabbitMqMessage> {
  /**
   * Each message goes through an exchange of its own
   */
  readonly hasMessageTopics = true

  private readonly definition: RabbitMqTopologyDefinition
  private readonly persistentMessages: boolean
  private readonly limits: RabbitMqLimits
  private readonly stopPeriod: StopPeriod
  private coreDependencies: CoreDependencies
  private logger: Logger
  private reportUnreadableMessage: TransportInitializationOptions['reportUnreadableMessage']
  private connection: RabbitMqConnection
  private topology: RabbitMqTopologyKeeper
  private serviceQueue: RabbitMqServiceQueue
  // Each connection has new ones of these
  private consumer: RabbitMqConsumer
  private publisher: RabbitMqPublisher
  private copier: RabbitMqMessageCopier

  /**
   * The name of the service queue, from `queueName`
   */
  readonly endpointName: string

  /**
   * Reads, replays and removes the dead letters of this service. Services can share the queue, and AMQP can't show a message
   * without taking it. So nobody else sees the dead letters until a look ends, and on a quorum queue their order can change.
   */
  readonly deadLetters: TransportDeadLetters

  constructor(private readonly configuration: RabbitMqTransportConfiguration) {
    this.endpointName = configuration.queueName
    this.definition = new RabbitMqTopologyDefinition(
      configuration.queueName,
      configuration.deadLetterQueueName || DEFAULT_DEAD_LETTER_QUEUE_NAME,
      configuration.queueType ?? 'quorum'
    )
    this.persistentMessages = configuration.persistentMessages ?? true
    this.limits = limitsOf(configuration)
    this.stopPeriod = new StopPeriod(this.limits.stopTimeoutMs)
    this.deadLetters = new RabbitMqDeadLetterReader(
      this.definition,
      () => this.connection,
      () => this.publisher,
      () => {
        const { managementUrl, connectionString } = configuration
        return managementUrl
          ? this.createManagementClient(managementUrl, connectionString)
          : undefined
      },
      this.limits
    )
  }

  prepare(coreDependencies: CoreDependencies): void {
    this.coreDependencies = coreDependencies
    this.logger = coreDependencies.loggerFactory(
      '@node-ts/bus-rabbitmq:rabbitmq-transport'
    )
    this.connection = new RabbitMqConnection(
      this.configuration,
      {
        ...DEFAULT_CONNECTION_RECOVERY,
        ...this.configuration.connectionRecovery
      },
      this.logger
    )
    this.topology = new RabbitMqTopologyKeeper(
      this.definition,
      this.connection,
      this.logger
    )
    this.serviceQueue = new RabbitMqServiceQueue(
      this.definition,
      this.connection,
      this.topology,
      this.stopPeriod,
      this.limits,
      this.logger
    )
  }

  async connect(options: TransportConnectionOptions): Promise<void> {
    this.logger.info('Connecting to RabbitMQ...')
    this.publisher = new RabbitMqPublisher(
      async () =>
        openPublishChannel(this.connection, this.serviceQueue, this.logger),
      this.logger,
      this.serviceQueue
    )
    this.serviceQueue.connecting(this.publisher)
    this.consumer = new RabbitMqConsumer(
      this.definition,
      this.connection,
      this.serviceQueue,
      this.publisher,
      this.limits.deliveryCheckMs,
      this.logger
    )
    this.copier = new RabbitMqMessageCopier(
      this.definition,
      this.topology,
      this.serviceQueue,
      this.publisher,
      this.consumer.deliveries,
      this.connection,
      this.stopPeriod,
      this.limits,
      this.logger
    )
    try {
      await this.connection.open(this.publisher)
      await this.consumer.open(options.concurrency)
    } catch (error) {
      // The bus may connect again, so nothing may be left of this attempt
      this.connection.startClosing()
      await this.connection.close(Date.now() + this.limits.stopTimeoutMs)
      throw error
    }
    this.logger.info('Connected to RabbitMQ')
  }

  /**
   * Says whether it's connected and consumes, and whether RabbitMQ reads what it sends. It's `failed` once
   * `connectionRecovery` has given up, or if it's disabled.
   *
   * A broker that stops answering without closing the connection is only noticed after two to three heartbeats that it
   * misses. Set `?heartbeat=10` in the `connectionString` to notice sooner than with RabbitMQ's 60 seconds.
   * @returns the state of the connection
   */
  connectionHealth(): ConnectionHealth {
    if (!this.connection?.isOpened) {
      return { status: 'unknown' }
    }
    const { acceptedAt: answeredAt } = this.consumer
    const problem =
      this.connection.problem ?? this.consumer.problem ?? this.publisher.problem
    return problem ? { ...problem, answeredAt } : { status: 'up', answeredAt }
  }

  /**
   * Checks, unless `verifyResources` is off or the transport only sends, that the service queue, its retry and dead
   * letter queues, their exchanges and the exchange of each message the bus handles exist, with passive declares. It
   * declares nothing. The exchange of a message the bus only sends is checked the first time it's sent to. Bindings
   * can't be checked without the management API, so they aren't.
   * @param options the messages the bus handles and sends, and whether to check its resources
   * @throws ResourcesNotProvisioned if an exchange or queue doesn't exist
   */
  async initialize(options: TransportInitializationOptions): Promise<void> {
    this.reportUnreadableMessage = options.reportUnreadableMessage
    this.logger.info('Initializing RabbitMQ transport')
    this.topology.initialize(options.autoProvision, options.verifyResources)
    if (options.verifyResources) {
      const resources = this.definition.listResources(
        this.definition.plan(options)
      )
      const missingResources =
        await this.topology.findMissingResources(resources)
      if (missingResources.length) {
        throw new ResourcesNotProvisioned(
          'RabbitMqTransport',
          missingResources.map(({ kind, name }) => `RabbitMQ ${kind} ${name}`)
        )
      }
    }
    this.logger.info('RabbitMQ transport initialized')
  }

  /**
   * Finds which messages have no exchange, with passive declares. From RabbitMQ 4.3.1, those need some permission on the
   * exchange, which writing to it is.
   * @param messageNames the `$name` of each message to check
   * @returns a description of each exchange that doesn't exist
   * @throws RabbitMqResourceCheckRefused if the user has no permission on an exchange
   */
  async findMissingMessageTopics(messageNames: string[]): Promise<string[]> {
    const missing = await this.topology.findMissingResources(
      messageNames.map(name => ({ kind: 'exchange', name }))
    )
    return missing.map(({ kind, name }) => `RabbitMQ ${kind} ${name}`)
  }

  /**
   * Declares a durable fanout exchange for each message, and unless the transport only sends, the service queue
   * with its exchange, the dead letter queue, a retry queue for each power of four of milliseconds a retry can be
   * delayed by (64 ms to about 50 days), and binds the exchange of each message the bus handles to the service
   * queue. Declaring is idempotent, so what exists is left as it is.
   *
   * It needs `configure` permission on every exchange and queue, `write` on the queues it binds and on the exchanges its
   * queues dead-letter to, which with quorum queues include `amq.default`, and `read` on its queues and the exchanges it
   * binds them to.
   * @param options the messages the bus handles and sends, and whether it's a dry run
   * @returns the exchanges, queues and bindings, and the permissions the transport needs at runtime
   * @throws RabbitMqQueueMismatch if the service queue exists with another type or other settings, such as one that 1.x
   * declared. Nothing else is declared then.
   */
  async provision(
    options: TransportProvisionOptions
  ): Promise<ProvisioningPlan> {
    const topology = this.definition.plan(options)
    const plan: ProvisioningPlan = {
      adapter: 'RabbitMqTransport',
      resources: this.definition.describe(topology),
      runtimePermissions: {
        format: 'rabbitmq-permissions',
        document: this.definition.runtimePermissions(topology)
      }
    }
    if (options.dryRun) {
      return plan
    }

    this.logger.info('Provisioning RabbitMQ exchanges and queues', {
      resources: plan.resources.length
    })
    await this.topology.provision(topology)
    return plan
  }

  /**
   * Finds the bindings of the service queue to exchanges the bus no longer handles, such as the exchange of a message
   * whose handler was removed, or of a custom handler that's gone, and with `apply`, unbinds them. Only bindings shaped
   * like those `provision()` makes are considered: from a fanout exchange to the service queue, with an empty routing
   * key and no arguments. Bindings from the default exchange and the queue's own `<queue>` exchange, and those of other
   * queues, are left as they are, and no exchange or queue is ever deleted.
   *
   * AMQP can't list bindings, so they're read from the management API at `managementUrl`
   * (`GET /api/queues/{vhost}/{queue}/bindings`, and `GET /api/exchanges/{vhost}/{exchange}` for each exchange's
   * type), which needs a user with the management tag and access to the vhost. They're removed over AMQP, which
   * needs `write` permission on the service queue and `read` on the exchanges.
   *
   * Nothing is removed or reported when the queue isn't bound to an exchange in `keep`, or, unless `allowMissing` is
   * set, when it doesn't exist or isn't bound to one the bus handles.
   *
   * With `only`, it only reports and removes what's in it, matched by exchange and queue. With `apply`, it tries every
   * binding even when one fails, each on a channel of its own since the broker closes a channel whose unbind it
   * refuses, and returns those that failed in `failed`.
   * @param options the messages the bus handles, whether to remove what's found, and what may be removed
   * @returns the bindings the bus no longer needs, and which were removed
   * @throws RabbitMqManagementUrlMissing if the transport isn't configured with a `managementUrl`
   * @throws RabbitMqManagementRequestFailed if the management API can't be reached or refuses a request
   * @throws PruneResourcesMissing if a binding in `keep` is missing, or the queue or a binding the bus needs is and
   * `allowMissing` isn't set
   */
  async prune(options: TransportPruneOptions): Promise<PruningPlan> {
    return new RabbitMqBindingPruner(
      this.definition,
      async () => this.connection.createChannel(),
      () => {
        const { managementUrl, connectionString, queueName } =
          this.configuration
        if (!managementUrl) {
          throw new RabbitMqManagementUrlMissing(queueName)
        }
        return this.createManagementClient(managementUrl, connectionString)
      },
      this.logger
    ).prune(options)
  }

  /**
   * Creates the client of the management API that `prune()` lists bindings with, and that the delivery limit of the dead letter
   * queue is read with
   * @param managementUrl the URL of the management API
   * @param connectionString the AMQP URL, for the vhost, and the credentials unless `managementUrl` has its own
   */
  protected createManagementClient(
    managementUrl: string,
    connectionString: string
  ): RabbitMqManagementClient {
    return new RabbitMqManagementClient(managementUrl, connectionString)
  }

  /**
   * Waits for the broker to confirm what it was sent, then closes the connection. Sends that can't be written any more
   * reject, as does every send after this.
   *
   * It waits a few seconds at most, except:
   * - for the copies of messages whose queue was deleted, until its signal is aborted. Nothing else has those messages.
   * - if the broker has stopped reading from the connection because it's low on memory or disk. Closing the connection
   *   would then lose what was sent, so it waits until the broker reads again.
   * @param options once its signal is aborted, it only waits in that last case
   */
  async dispose(options?: DisposeOptions): Promise<void> {
    const { stopTimeoutMs } = this.limits
    const closing = this.close(
      options?.signal.aborted ? 0 : stopTimeoutMs,
      // Copies of unread messages can also wait for the topology first
      options?.signal ?? AbortSignal.timeout(2 * stopTimeoutMs)
    )
    await closeOrDestroy(
      async () => closing,
      () => {
        if (!this.publisher?.isBlocked) {
          this.connection.destroy()
        }
      },
      options?.signal
    )
    if (this.publisher?.isBlocked) {
      await closing
    }
  }

  private async close(
    timeoutMs: Milliseconds,
    signal: AbortSignal
  ): Promise<void> {
    await this.consumer?.unreadKept(signal)
    this.stopPeriod.freeze()
    this.connection.startClosing()
    const deadline =
      (await this.publisher?.close(timeoutMs, signal)) ?? Date.now()
    if (!this.publisher?.isBlocked) {
      await this.consumer?.close(deadline, signal)
    }
    await this.connection.close(deadline, signal)
  }

  /**
   * Checks RabbitMQ accepts a message's attributes and headers before the bus buffers, stores or sends it
   * @param outgoing the message that will be sent, with its attributes and headers
   * @throws TransportHeaderReserved if a header is named `attributes`, `stickyAttributes`, `sentAt`,
   * `failedAttempts`, `abandonedDeliveries`, `bus-failure`, `droppedHeaders`, `deadLetterPending`, `x-death`,
   * `x-delivery-count` or `x-acquired-count`, or starts with `x-first-death-` or `x-last-death-`
   * @throws MessageNotSendable if the headers, with the attributes, are over 57,343 bytes, the name of a header or the
   * `correlationId`, `messageId` or `replyTo` is over 255 bytes, or a header is a number AMQP can't hold
   */
  assertSendable({
    message,
    attributes,
    headers
  }: TransportOutgoingMessage): void {
    toPublishOptions(message.$name, attributes, headers)
  }

  /**
   * Publishes an event to its fanout exchange, and resolves once the broker confirms it has it
   * @param event the event to publish
   * @param messageAttributes the attributes to publish it with, written as JSON headers
   * @param sendOptions native headers from outgoing middleware, written as AMQP headers as they are
   * @throws TransportHeaderReserved if a header has a name the transport or broker writes (see `assertSendable`)
   * @throws MessageNotSendable if its attributes or headers can't be sent (see `assertSendable`)
   * @throws RabbitMqMessageNotConfirmed if RabbitMQ refuses the message, or doesn't confirm it before the send's time
   * is up or the bus is disposed
   * @throws RabbitMqTopologyRefused if this service handles the message, and RabbitMQ refuses to let a bus that uses
   * `withAutoProvision()` declare its queues and bindings again
   */
  async publish<TEvent extends Event>(
    event: TEvent,
    messageAttributes?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void> {
    await this.publishMessage(
      { exchange: event.$name, routingKey: '' },
      event,
      messageAttributes,
      sendOptions
    )
  }

  /**
   * Sends a command to its fanout exchange, and resolves once the broker confirms it has it
   * @param command the command to send
   * @param messageAttributes the attributes to send it with, written as JSON headers
   * @param sendOptions native headers from outgoing middleware, written as AMQP headers as they are
   * @throws TransportHeaderReserved if a header has a name the transport or broker writes (see `assertSendable`)
   * @throws MessageNotSendable if its attributes or headers can't be sent (see `assertSendable`)
   * @throws RabbitMqMessageNotConfirmed if RabbitMQ refuses the message, or doesn't confirm it before the send's time
   * is up or the bus is disposed
   * @throws RabbitMqTopologyRefused if this service handles the message, and RabbitMQ refuses to let a bus that uses
   * `withAutoProvision()` declare its queues and bindings again
   */
  async send<TCommand extends Command>(
    command: TCommand,
    messageAttributes?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void> {
    await this.publishMessage(
      { exchange: command.$name, routingKey: '' },
      command,
      messageAttributes,
      sendOptions
    )
  }

  /**
   * Sends a message straight to the queue at a return address through the default exchange, with the queue name as
   * the routing key, so it isn't delivered through any exchange binding and only that queue receives it. The bus
   * calls it for `ctx.reply()`.
   * @param address the name of the queue to send to, which is the `queueName` of the transport that reads it
   * @param message the command or event to send
   * @param messageAttributes the attributes to send it with, written as for `send`
   * @param sendOptions native headers from outgoing middleware, written as AMQP headers as they are
   * @throws TransportHeaderReserved if a header has a name the transport or broker writes (see `assertSendable`)
   * @throws MessageNotSendable if its attributes or headers can't be sent (see `assertSendable`)
   * @throws EndpointNotFound if the queue doesn't exist
   * @throws RabbitMqMessageNotConfirmed if RabbitMQ refuses the message, or doesn't confirm it before the send's time
   * is up or the bus is disposed
   */
  async sendToAddress(
    address: string,
    message: Message,
    messageAttributes?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void> {
    await this.publishMessage(
      { exchange: DEFAULT_EXCHANGE, routingKey: address },
      message,
      messageAttributes,
      sendOptions
    )
  }

  /**
   * Copies a message to the dead letter queue with its properties and headers, plus its failure metadata in a
   * `bus-failure` header, then acks it. Headers that don't fit are left out, and named in a `droppedHeaders` header.
   * @param transportMessage the message to dead-letter
   * @param failure why and where it failed
   */
  async fail(
    transportMessage: TransportMessage<unknown>,
    failure: MessageFailure
  ): Promise<void> {
    const rawMessage = transportMessage.raw as GetMessage
    await this.copier.deadLetter(rawMessage, failure)
  }

  /**
   * Starts receiving. If the service queue is missing, such as when it was deleted while the transport was stopped, it's
   * declared again when the bus provisioned at startup. Otherwise the transport receives once the queue exists.
   * @throws ResourcesNotProvisioned if the queue is missing, the bus didn't provision at startup and connection recovery
   * is disabled
   */
  async start(): Promise<void> {
    this.stopPeriod.reset()
    this.publisher.limitSends(undefined)
    await this.consumer.start()
  }

  /**
   * Stops receiving. It cancels the consumer, releases the reads still waiting, and returns the messages that were
   * received but not read to the queue. Messages being handled can still be settled until the transport disconnects.
   *
   * It waits at most a few seconds for the broker to confirm the cancel. The unread messages are returned once it does,
   * or by the broker when the transport disconnects.
   *
   * Handlers can still send, and their sends still wait until RabbitMQ confirms them, however long that takes, since
   * nothing else would send them. A warning is logged after a few seconds. A message the bus has stored rejects by then,
   * and is sent later. So does returning or dead-lettering a message, but that can still complete until the transport
   * disconnects. If the message's queue was deleted, it waits until then, since nothing else has the message.
   *
   * What waits for the topology is given up on after those few seconds. A send rejects, since it was never sent, and a
   * message that was going to be retried is dead-lettered, since its queue may be gone.
   */
  async stop(): Promise<void> {
    // Before the publisher's limit, so that it doesn't warn that it waits for these
    this.stopPeriod.begin(() => this.publisher.recheckHeld())
    this.publisher.limitSends(this.limits.stopTimeoutMs)
    await this.consumer.stop(this.limits.stopTimeoutMs, this.copier)
  }

  /**
   * Waits for the next consumed message. A message that can't be parsed is sent to the dead letter
   * queue and acked, and undefined is returned. A dead letter that waits for its queue is sent there again, and the next
   * message is read. So it is when a classic queue delivers a message again: the queue doesn't count that, so the message
   * is replaced with a copy that has the count.
   */
  async readNextMessage(): Promise<
    TransportMessage<RabbitMqMessage> | undefined
  > {
    let rabbitMessage = await this.consumer.receiveMessage()
    while (
      rabbitMessage &&
      ((await this.copier.deadLetterIfPending(rabbitMessage)) ||
        (await this.copier.countAbandonedDelivery(rabbitMessage)))
    ) {
      // Returning undefined while started would make the worker sleep before it reads the next. Once stopped, waiting
      // for another would never end.
      rabbitMessage = this.consumer.isRunning
        ? await this.consumer.receiveMessage()
        : undefined
    }
    if (!rabbitMessage) {
      return undefined
    }

    try {
      return toTransportMessage(
        rabbitMessage,
        this.coreDependencies.messageSerializer,
        this.definition.retryQueueExchange
      )
    } catch (error) {
      // Parsing fails the same way on every delivery, so retrying can't help, and leaving the
      // message unsettled would hold a prefetch slot forever
      this.logger.warn(
        'Could not parse message. It will be sent to the dead letter queue',
        {
          messageId: rabbitMessage.properties.messageId,
          deadLetterQueue: this.definition.deadLetterQueueName,
          error: serializeError(error)
        }
      )
      const failure = createMessageFailure(error, {
        failedAttempts: this.getFailedAttempts(rabbitMessage) + 1,
        endpoint: this.definition.queueName,
        messageId: rabbitMessage.properties.messageId as string | undefined
      })
      const deadLettered = this.copier.deadLetter(rabbitMessage, failure)
      this.reportUnreadableMessage?.(failure, deadLettered)
      await deadLettered
      return undefined
    }
  }

  async deleteMessage(
    message: TransportMessage<RabbitMqMessage>
  ): Promise<void> {
    this.logger.debug('Deleting message', {
      messageId: message.raw.properties.messageId as string | undefined
    })
    this.consumer.deliveries.settle(message.raw, 'deleted', channel =>
      channel.ack(message.raw)
    )
  }

  /**
   * Returns a message to the service queue after `retryDelay`, counting one more failed attempt in its
   * `failedAttempts` header.
   *
   * The message is copied into a retry queue with a per-message TTL, and acked once the broker confirms the copy. When
   * the TTL expires, the retry queue dead-letters it back to the service queue. If the retry queue is missing, it goes
   * to the back of the service queue after a few seconds instead.
   * @param message the message to return
   * @param retryDelay how long until it's redelivered, in milliseconds
   * @throws MessageNotSendable if its headers leave no room to count another attempt. The message isn't settled, so the
   * bus dead-letters it.
   */
  async returnMessage(
    message: TransportMessage<RabbitMqMessage>,
    retryDelay: Milliseconds
  ): Promise<void> {
    await this.copier.retry(
      message.raw,
      retryDelay,
      this.getFailedAttempts(message.raw) + 1
    )
  }

  /**
   * Puts a message back in the service queue after `delay`, unhandled, with the same failed attempts and abandoned
   * deliveries. It's copied as `returnMessage` does.
   * @param message the message to put back
   * @param delay how long until it's redelivered, in milliseconds. Without one, it goes to the back of the service queue.
   */
  async setAside(
    message: TransportMessage<RabbitMqMessage>,
    delay: Milliseconds
  ): Promise<void> {
    await this.copier.setAside(message.raw, delay || undefined)
  }

  private getFailedAttempts(message: RabbitMqMessage): number {
    return getFailedAttempts(message, this.definition.retryQueueExchange)
  }

  /**
   * Sends a message, and waits for the broker to confirm it
   * @param destination the exchange to publish to and the routing key. A message's own fanout exchange is declared or
   * checked first, and the default exchange routes to the queue named by the routing key.
   */
  private async publishMessage(
    { exchange, routingKey }: { exchange: string; routingKey: string },
    message: Message,
    messageOptions: MessageAttributes = {
      attributes: {},
      stickyAttributes: {}
    },
    sendOptions: TransportSendOptions = {}
  ): Promise<void> {
    const options = toPublishOptions(
      message.$name,
      messageOptions,
      sendOptions.headers ?? {}
    )
    const payload = this.coreDependencies.messageSerializer.serialize(message)
    const isToQueue = exchange === DEFAULT_EXCHANGE

    await this.publisher.publish(
      {
        messageName: message.$name,
        exchange,
        routingKey,
        content: Buffer.from(payload),
        options: {
          ...options,
          persistent: this.persistentMessages,
          // An event with no subscribers is fine, but a reply always has a queue
          mandatory: isToQueue
        },
        ensureExchange: isToQueue
          ? undefined
          : again =>
              this.serviceQueue.ensureExchange(exchange, message.$name, again)
      },
      sendOptions.timeoutMs
    )
  }
}
