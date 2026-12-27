import {
  closeOrDestroy,
  CoreDependencies,
  createMessageFailure,
  DEFAULT_DEAD_LETTER_QUEUE_NAME,
  DisposeOptions,
  Logger,
  MessageFailure,
  MessageNotSendable,
  Milliseconds,
  ProvisioningPlan,
  PruningPlan,
  ResourcesNotProvisioned,
  serializeError,
  Transport,
  TransportConnectionOptions,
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
import { ConsumeMessage, GetMessage, Message as RabbitMqMessage } from 'amqplib'
import { isChannelLost } from './broker-error'
import { RabbitMqManagementUrlMissing } from './error'
import { openPublishChannel } from './open-publish-channel'
import { RabbitMqBindingPruner } from './rabbitmq-binding-pruner'
import { RabbitMqConnection } from './rabbitmq-connection'
import { RabbitMqConnectionRecoveryConfiguration } from './rabbitmq-connection-recovery-configuration'
import { RabbitMqConsumer } from './rabbitmq-consumer'
import { limitsOf, RabbitMqLimits } from './rabbitmq-limits'
import { RabbitMqManagementClient } from './rabbitmq-management-client'
import { RabbitMqMessageCopier } from './rabbitmq-message-copier'
import {
  getFailedAttempts,
  toPublishOptions,
  toTransportMessage
} from './rabbitmq-message-format'
import {
  DEFAULT_EXCHANGE,
  OutgoingRabbitMqMessage,
  RabbitMqPublisher,
  TopologyRefusal
} from './rabbitmq-publisher'
import { RabbitMqTopologyDefinition } from './rabbitmq-topology'
import { RabbitMqTopologyKeeper } from './rabbitmq-topology-keeper'
import { RabbitMqTransportConfiguration } from './rabbitmq-transport-configuration'
import { StopPeriod } from './stop-period'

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
  private connection: RabbitMqConnection
  private topology: RabbitMqTopologyKeeper
  private consumer: RabbitMqConsumer
  /**
   * Sends messages on a channel of its own. Each connection has a new one.
   */
  private publisher: RabbitMqPublisher
  /**
   * Copies the messages that are retried or dead-lettered
   */
  private copier: RabbitMqMessageCopier

  /**
   * The name of the service queue, from `queueName`
   */
  readonly endpointName: string

  constructor(private readonly configuration: RabbitMqTransportConfiguration) {
    this.endpointName = configuration.queueName
    this.definition = new RabbitMqTopologyDefinition(
      configuration.queueName,
      configuration.deadLetterQueueName || DEFAULT_DEAD_LETTER_QUEUE_NAME
    )
    this.persistentMessages = configuration.persistentMessages ?? true
    this.limits = limitsOf(configuration)
    this.stopPeriod = new StopPeriod(this.limits.stopTimeoutMs)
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
      {
        topologyChanged: () => this.publisher.topologyChanged(),
        heldCount: () => this.publisher.heldCount,
        isRestoringConsumer: () => this.consumer.isRecovering
      },
      this.logger
    )
    this.consumer = new RabbitMqConsumer(
      this.definition.queueName,
      this.connection,
      {
        serviceQueueExists: async () => this.topology.serviceQueueExists(),
        restoreServiceQueue: async () => this.topology.restoreServiceQueue(),
        queueMayBeMissing: () => this.topology.queueMayBeMissing(),
        // So a copy that's held for one of its messages is given up
        channelLost: () => this.publisher.topologyChanged(),
        keepUnread: async message => this.keepUnread(message)
      },
      this.logger
    )
    this.copier = new RabbitMqMessageCopier(
      {
        publishCopy: async (copy, isNeeded) =>
          this.publisher.publishCopy(copy, isNeeded),
        canSettle: message => this.consumer.deliveries.canSettle(message),
        settle: (message, action, settle) =>
          this.consumer.deliveries.settle(message, action, settle),
        prepareRetryQueue: async (message, queue) =>
          this.prepareRetryQueue(message, queue),
        forgetQueue: queue => this.topology.forgetQueue(queue),
        declaresQueues: () => this.topology.declaresAtRuntime,
        restoreQueues: async () => {
          try {
            await this.topology.restoreServiceQueue()
          } catch {
            // The service queue's settings mustn't keep messages from being dead-lettered
            await this.topology.declareDeadLetterQueue()
          }
        },
        pauseUnlessStopped: async delay =>
          this.connection.waitFor(delay, this.stopPeriod.signal),
        stopSignal: () => this.stopPeriod.signal,
        stopDeadline: startedAt =>
          this.stopPeriod.deadline(startedAt, !!this.topology.refusal),
        mayLoseOriginals: () =>
          this.stopPeriod.signal.aborted && this.isQueueInDoubt()
      },
      {
        serviceQueue: this.definition.queueName,
        deadLetterQueue: this.definition.deadLetterQueueName,
        retryQueue: this.definition.retryQueue
      },
      this.logger,
      this.limits
    )
  }

  async connect(options: TransportConnectionOptions): Promise<void> {
    this.logger.info('Connecting to RabbitMQ...')
    this.topology.clearRefusal()
    this.publisher = new RabbitMqPublisher(
      async () =>
        openPublishChannel(this.connection, this.topology, this.logger),
      this.logger,
      {
        topologyRefusal: message => this.topologyRefusalFor(message)
      }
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
   * Checks, unless `verifyResources` is off or the transport only sends, that the service queue, its retry and dead
   * letter queues, their exchanges and the exchange of each message the bus handles exist, with passive declares. It
   * declares nothing. The exchange of a message the bus only sends is checked the first time it's sent to. Bindings
   * can't be checked without the management API, so they aren't.
   * @param options the messages the bus handles and sends, and whether to check its resources
   * @throws ResourcesNotProvisioned if an exchange or queue doesn't exist
   */
  async initialize(options: TransportInitializationOptions): Promise<void> {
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
   * Declares a durable fanout exchange for each message, and unless the transport only sends, the service queue
   * with its exchange, the dead letter queue, a retry queue for each power of two of milliseconds a retry can be
   * delayed by (1 ms to about 50 days), and binds the exchange of each message the bus handles to the service
   * queue. Declaring is idempotent, so what exists is left as it is.
   *
   * It needs `configure` permission on every exchange and queue, `write` on the queues it binds and `read` on the
   * exchanges it binds them to.
   * @param options the messages the bus handles and sends, and whether it's a dry run
   * @returns the exchanges, queues and bindings, and the permissions the transport needs at runtime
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
    await this.topology.provision(await this.consumer.getChannel(), topology)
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
   * Creates the client of the management API that `prune()` lists bindings with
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
   * It waits a few seconds at most, unless the broker has stopped reading from the connection because it's low on memory
   * or disk. Closing the connection would then lose what was sent, so it waits until the broker reads again.
   * @param options once its signal is aborted, it only waits in that last case
   */
  async dispose(options?: DisposeOptions): Promise<void> {
    const closing = this.close(
      options?.signal.aborted ? 0 : this.limits.stopTimeoutMs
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

  private async close(timeoutMs: Milliseconds): Promise<void> {
    await this.consumer.unreadKept()
    this.stopPeriod.freeze()
    this.connection.startClosing()
    const deadline = (await this.publisher?.close(timeoutMs)) ?? Date.now()
    if (!this.publisher?.isBlocked) {
      await this.consumer.close(deadline)
    }
    await this.connection.close(deadline)
  }

  /**
   * Checks RabbitMQ accepts a message's attributes and headers before the bus buffers, stores or sends it
   * @param outgoing the message that will be sent, with its attributes and headers
   * @throws TransportHeaderReserved if a header is named `attributes`, `stickyAttributes`, `sentAt`,
   * `failedAttempts`, `bus-failure`, `droppedHeaders`, `deadLetterPending` or `x-death`, or starts with `x-first-death-` or `x-last-death-`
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
   * disconnects.
   *
   * What waits for the topology is given up on after those few seconds. A send rejects, since it was never sent, and a
   * message that was going to be retried is dead-lettered, since its queue may be gone.
   */
  async stop(): Promise<void> {
    // Before the publisher's limit, so that it doesn't warn that it waits for these
    this.stopPeriod.begin(() => this.publisher.topologyChanged())
    this.publisher.limitSends(this.limits.stopTimeoutMs)
    await this.consumer.stop(this.limits.stopTimeoutMs)
  }

  /**
   * Whether the service queue may be missing, or not be the one that messages were received from, so that returning them to
   * it could lose them. It's there while it's consumed from.
   */
  private isQueueInDoubt(): boolean {
    return !!this.topology.refusal && !this.consumer.isQueueThere
  }

  /**
   * Copies a message that wasn't read to another queue, without counting an attempt. It's dead-lettered if its headers
   * leave no room for a retry, as the bus does with a message it has read.
   */
  private async keepUnread(message: ConsumeMessage): Promise<void> {
    const failedAttempts = this.getFailedAttempts(message)
    try {
      if (await this.copier.deadLetterIfPending(message)) {
        return
      }
      try {
        await this.copier.retry(message, 0, failedAttempts)
      } catch (error) {
        if (!(error instanceof MessageNotSendable)) {
          throw error
        }
        await this.copier.deadLetter(
          message,
          createMessageFailure(error, {
            failedAttempts,
            endpoint: this.endpointName,
            messageId: message.properties.messageId as string | undefined
          })
        )
      }
    } catch (error) {
      this.logger.error('Could not keep a message that was not handled', {
        messageId: message.properties.messageId,
        error: serializeError(error)
      })
    }
  }

  /**
   * Waits for the next consumed message. A message that can't be parsed is sent to the dead letter
   * queue and acked, and undefined is returned. A dead letter that waits for its queue is sent there again, and the next
   * message is read.
   */
  async readNextMessage(): Promise<
    TransportMessage<RabbitMqMessage> | undefined
  > {
    let rabbitMessage = await this.consumer.receiveMessage()
    while (
      rabbitMessage &&
      (await this.copier.deadLetterIfPending(rabbitMessage))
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
      await this.copier.deadLetter(
        rabbitMessage,
        createMessageFailure(error, {
          failedAttempts: this.getFailedAttempts(rabbitMessage) + 1,
          endpoint: this.endpointName,
          messageId: rabbitMessage.properties.messageId as string | undefined
        })
      )
      return undefined
    }
  }

  async deleteMessage(
    message: TransportMessage<RabbitMqMessage>
  ): Promise<void> {
    this.logger.debug('Deleting message', {
      rawMessage: {
        ...message.raw,
        content: message.raw.content.toString()
      }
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
   * Checks or declares the retry queue a message is about to be copied to
   * @throws ResourcesNotProvisioned if the bus didn't provision at startup and the queue doesn't exist
   */
  private async prepareRetryQueue(
    message: RabbitMqMessage,
    retryQueue: string
  ): Promise<void> {
    try {
      await this.topology.ensureRetryQueue(retryQueue)
    } catch (error) {
      // A closed channel is logged as stale when settling the message
      if (
        this.consumer.deliveries.canSettle(message) &&
        !isChannelLost(error)
      ) {
        throw error
      }
    }
  }

  private getFailedAttempts(message: RabbitMqMessage): number {
    return getFailedAttempts(message, this.definition.retryQueueExchange)
  }

  /**
   * Why a message can't be sent yet, if the topology it needs may be missing, so that RabbitMQ could confirm it but then
   * drop it.
   *
   * Only the exchanges this service handles need its topology. A message sent straight to a queue is returned if the
   * queue is missing, so it can't be lost that way. While a node is down, though, RabbitMQ would refuse to keep one for
   * the service queue.
   *
   * A retry comes back through the service queue's exchange. If the queue was deleted, that would drop it, so its copy
   * waits. With a consumer, the queue is there.
   *
   * Nothing waits for longer than the transport takes to stop.
   */
  private topologyRefusalFor({
    exchange,
    routingKey,
    isCopy,
    isLastResort
  }: OutgoingRabbitMqMessage): TopologyRefusal | undefined {
    const refusal = this.topology.refusal
    if (!refusal || isLastResort) {
      return undefined
    }
    const isAffected = isCopy
      ? this.isQueueInDoubt() &&
        routingKey !== this.definition.deadLetterQueueName
      : exchange === DEFAULT_EXCHANGE
        ? this.topology.declaresAtRuntime &&
          refusal.isTemporary &&
          routingKey === refusal.queueName
        : this.topology.isHandled(exchange)
    if (!isAffected) {
      return undefined
    }
    if (!isCopy && !refusal.isTemporary) {
      return refusal
    }
    return this.stopPeriod.isOverdue
      ? { ...refusal, isTemporary: false, hasStopped: true }
      : { ...refusal, isTemporary: true }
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
          : again => this.topology.ensureExchange(exchange, again)
      },
      sendOptions.timeoutMs
    )
  }
}
