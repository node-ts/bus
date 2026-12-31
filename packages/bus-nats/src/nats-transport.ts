import {
  ConnectionHealth,
  CoreDependencies,
  DisposeOptions,
  EndpointNotFound,
  Logger,
  MessageFailure,
  MessageNotSendable,
  Milliseconds,
  ProvisioningPlan,
  PruningPlan,
  ResourcesNotProvisioned,
  Transport,
  TransportDeadLetters,
  TransportInitializationOptions,
  TransportMessage,
  TransportOutgoingMessage,
  TransportProvisionOptions,
  TransportPruneOptions,
  TransportSendOptions,
  closeOrDestroy
} from '@node-ts/bus-core'
import {
  Command,
  Event,
  Message,
  MessageAttributes
} from '@node-ts/bus-messages'
import { randomUUID } from 'node:crypto'
import { InvalidNatsAckWait } from './error'
import { NatsTransportConnection } from './nats-connection'
import { NatsDeadLetters } from './nats-dead-letters'
import { assertPayloadFits, toNatsHeaders } from './nats-message-format'
import { DEFAULT_PREFIX, NatsNames } from './nats-names'
import { NatsProvisioner } from './nats-provisioner'
import { NatsPruner } from './nats-pruner'
import { NatsPublisher, NatsWrite } from './nats-publisher'
import { NatsConsumerName, NatsReceiver } from './nats-receiver'
import { NatsSettler } from './nats-settler'
import { NatsTopology } from './nats-topology'
import { NatsTransportConfiguration } from './nats-transport-configuration'
import { NatsTransportMessage } from './nats-transport-message'

/**
 * How long a message is left with its receiver before it's delivered again, unless `ackWaitMs` is set
 */
export const DEFAULT_ACK_WAIT_MS: Milliseconds = 30_000

/**
 * A transport for NATS, on JetStream streams. Sent and published messages go to a stream that all services share, where
 * each has a consumer for those it handles. Replies, retries and replayed dead letters go to a stream of the queue's own, and
 * messages that ran out of attempts to the dead letter stream, until they're replayed or removed.
 *
 * A received message is delivered again if it isn't settled within `ackWaitMs`, such as when the process stops. NATS holds
 * back a message that's retried later, so that wait outlives the process too.
 *
 * It needs NATS 2.12.4 or later with JetStream. Its streams and consumers are created by `provision()`, at deploy time or with
 * `withAutoProvision()`.
 * @example
 * const transport = new NatsTransport({
 *   queueName: 'order-booking-service',
 *   connection: { servers: process.env.NATS_URL }
 * })
 */
export class NatsTransport implements Transport<NatsTransportMessage> {
  /**
   * The name of the queue the transport receives from, from `queueName`
   */
  readonly endpointName: string

  /**
   * Reads, replays and removes the dead letters of every service with the same `prefix`. It needs permissions that a running
   * service doesn't.
   */
  readonly deadLetters: TransportDeadLetters

  private coreDependencies: CoreDependencies
  private logger: Logger
  private readonly names: NatsNames
  private readonly connection: NatsTransportConnection
  private readonly publisher: NatsPublisher
  private readonly settler: NatsSettler
  private readonly receiver: NatsReceiver
  private readonly provisioner: NatsProvisioner
  private readonly pruner: NatsPruner
  /**
   * The consumers to receive from, once it's initialized
   */
  private consumers: NatsConsumerName[] = []

  /**
   * @param configuration the queue, and how to connect to NATS
   * @throws InvalidNatsName if `queueName` or `prefix` is empty or too long
   * @throws InvalidNatsAckWait if `ackWaitMs` isn't a whole number above 0
   */
  constructor(configuration: NatsTransportConfiguration) {
    const {
      queueName,
      connection = {},
      prefix = DEFAULT_PREFIX,
      ackWaitMs = DEFAULT_ACK_WAIT_MS,
      replicas
    } = configuration
    if (!Number.isSafeInteger(ackWaitMs) || ackWaitMs <= 0) {
      throw new InvalidNatsAckWait(ackWaitMs)
    }
    const getLogger = () => this.logger
    this.endpointName = queueName
    this.names = new NatsNames(queueName, prefix)
    this.connection = new NatsTransportConnection(
      connection,
      this.names.inboxPrefix,
      this.names.anyQueueSubject,
      getLogger
    )
    this.publisher = new NatsPublisher(this.connection, getLogger)
    this.settler = new NatsSettler(
      this.connection,
      this.publisher,
      this.names,
      ackWaitMs,
      getLogger
    )
    this.receiver = new NatsReceiver(
      this.connection,
      this.settler,
      body => this.coreDependencies.messageSerializer.deserialize(body),
      queueName,
      getLogger
    )
    this.provisioner = new NatsProvisioner(
      this.connection,
      this.names,
      new NatsTopology(this.names, this.connection.inboxPrefix),
      { ackWaitMs, replicas },
      getLogger
    )
    this.pruner = new NatsPruner(
      this.connection,
      this.names,
      this.provisioner,
      getLogger
    )
    this.deadLetters = new NatsDeadLetters(
      this.connection,
      this.publisher,
      this.names
    )
  }

  /**
   * How long a message is left with its receiver once it's read or renewed: the shortest that the queue's consumers have,
   * which `provision()` sets from `ackWaitMs`
   */
  get leaseMs(): Milliseconds {
    return this.settler.leaseMs
  }

  /**
   * Keeps the bus' serializer, which messages are written and read with, and creates the transport's logger
   * @param coreDependencies the dependencies of the bus the transport belongs to
   */
  prepare(coreDependencies: CoreDependencies): void {
    this.coreDependencies = coreDependencies
    this.logger = coreDependencies.loggerFactory(
      '@node-ts/bus-nats:nats-transport'
    )
  }

  /**
   * Connects to NATS. Once it has, the connection is opened again whenever it's lost.
   * @throws NatsAuthenticationFailed if the server refuses the credentials
   * @throws NatsServerTooOld if the server is older than 2.12.4
   */
  async connect(): Promise<void> {
    this.logger.info('Connecting nats transport')
    await this.connection.connect()
  }

  /**
   * Says whether the connection can be used, and whether the server has answered for each consumer. It's `failed` once the
   * connection is closed for good, which needs an option in `connection`, such as `maxReconnectAttempts`.
   * @returns the state of the connection
   */
  connectionHealth(): ConnectionHealth {
    const connection = this.connection.health()
    const receiving = this.receiver.health()
    return connection.status === 'up'
      ? receiving
      : { ...connection, answeredAt: receiving.answeredAt }
  }

  /**
   * Checks, unless `verifyResources` is off, that the streams exist, and that the queue's consumers receive each message the
   * bus handles. It creates nothing.
   * @param options the messages the bus handles, and whether to check its resources
   * @throws ResourcesNotProvisioned if something the bus needs doesn't exist
   * @throws NatsStreamLimitsInactiveThreshold if a stream it receives from limits its consumers' `inactive_threshold`
   * @throws NatsJetStreamNotAvailable if JetStream doesn't answer
   */
  async initialize(options: TransportInitializationOptions): Promise<void> {
    this.logger.info('Initializing nats transport')
    this.receiver.reportUnreadableMessage = options.reportUnreadableMessage
    const { consumers, missing, leaseMs } =
      await this.provisioner.check(options)
    if (options.verifyResources && missing.length) {
      throw new ResourcesNotProvisioned('NatsTransport', missing)
    }
    this.consumers = consumers
    this.settler.leaseMs = leaseMs ?? this.settler.leaseMs
    this.logger.info('Nats transport initialized')
  }

  /**
   * Creates the streams, and unless the bus only sends, the queue's consumers, or adds the messages they don't receive yet. It
   * never changes a stream or removes anything. Streams that others manage, for the topics of custom handlers, must exist.
   * @param options the messages the bus handles, and whether it's a dry run
   * @returns the streams and subscriptions, and the permissions the transport needs at runtime
   * @throws NatsStreamLimitsInactiveThreshold if a stream it receives from limits its consumers' `inactive_threshold`
   * @throws ResourcesNotProvisioned if no stream has the topic of a custom handler
   * @throws NatsStreamNotUsable if a stream exists with settings that would lose messages
   * @throws NatsReplicasNotAvailable if the cluster has too few servers for `replicas`
   */
  async provision(
    options: TransportProvisionOptions
  ): Promise<ProvisioningPlan> {
    return this.provisioner.provision(options)
  }

  /**
   * Finds the subjects that the queue's consumers receive for messages the bus no longer handles, and with `apply`, removes
   * them. Removing one deletes the messages that the service hasn't received yet, so one that may have any is left as it is,
   * and returned in `failed` with a `NatsMessagesUnread`.
   * @param options the messages the bus handles, whether to remove what's found, and what may be removed
   * @returns what the transport found, removed and left
   * @throws PruneResourcesMissing if a consumer doesn't receive a message that the bus handles, unless `allowMissing` is set,
   * or one in `keep`
   */
  async prune(options: TransportPruneOptions): Promise<PruningPlan> {
    return this.pruner.prune(options)
  }

  /**
   * Checks that NATS takes the headers of a message, before the bus buffers, stores or sends it
   * @param outgoing the message that will be sent, with its attributes and headers
   * @throws TransportHeaderReserved if a header has a name that the transport or NATS uses itself
   * @throws MessageNotSendable if NATS would refuse the headers
   * @throws InvalidNatsName if the message's name is too long
   */
  assertSendable({
    message,
    attributes,
    headers
  }: TransportOutgoingMessage): void {
    this.names.messageSubject(message.$name)
    toNatsHeaders(message.$name, attributes, headers)
  }

  /**
   * Publishes an event to every service that handles it. NATS drops it if none has been provisioned to.
   * @param event the event to publish
   * @param messageAttributes the attributes to publish it with
   * @param sendOptions native headers from outgoing middleware, and how long to try for
   * @throws TransportHeaderReserved if a header has a name that the transport or NATS uses itself
   * @throws MessageNotSendable if NATS refuses the message, however often it's sent
   * @throws ResourcesNotProvisioned if the stream of messages doesn't exist
   */
  async publish<TEvent extends Event>(
    event: TEvent,
    messageAttributes?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void> {
    await this.sendToHandlers(event, messageAttributes, sendOptions)
  }

  /**
   * Sends a command to the service that handles it. NATS drops it if none has been provisioned to.
   * @param command the command to send
   * @param messageAttributes the attributes to send it with
   * @param sendOptions native headers from outgoing middleware, and how long to try for
   * @throws TransportHeaderReserved if a header has a name that the transport or NATS uses itself
   * @throws MessageNotSendable if NATS refuses the message, however often it's sent
   * @throws ResourcesNotProvisioned if the stream of messages doesn't exist
   */
  async send<TCommand extends Command>(
    command: TCommand,
    messageAttributes?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void> {
    await this.sendToHandlers(command, messageAttributes, sendOptions)
  }

  /**
   * Sends a message straight to a queue. The bus calls it for `ctx.reply()`.
   * @param address the name of the queue, which is the `queueName` of the transport that reads it
   * @param message the command or event to send
   * @param messageAttributes the attributes to send it with
   * @param sendOptions native headers from outgoing middleware, and how long to try for
   * @throws TransportHeaderReserved if a header has a name that the transport or NATS uses itself
   * @throws MessageNotSendable if NATS refuses the message, however often it's sent
   * @throws EndpointNotFound if that queue hasn't been provisioned
   */
  async sendToAddress(
    address: string,
    message: Message,
    messageAttributes?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void> {
    const subject = this.names.addressSubject(address)
    if (!subject) {
      throw new EndpointNotFound('NatsTransport')
    }
    await this.write(
      { subject, target: 'address' },
      message,
      messageAttributes,
      sendOptions
    )
  }

  /**
   * Starts receiving. It doesn't wait for the server to answer: `connectionHealth()` says when it has.
   */
  async start(): Promise<void> {
    this.receiver.start(this.consumers)
  }

  /**
   * Stops receiving, and puts back what was received and not read, without counting an attempt. Messages being handled can
   * still be settled until the transport is disposed.
   */
  async stop(): Promise<void> {
    await this.receiver.stop()
  }

  /**
   * Receives the next message, and waits for one while there's none. One that can't be parsed is dead-lettered.
   * @throws ResourcesNotProvisioned if a consumer of the queue doesn't exist
   */
  async readNextMessage(): Promise<
    TransportMessage<NatsTransportMessage> | undefined
  > {
    return this.receiver.read()
  }

  /**
   * Removes a message that's been handled from the queue
   * @param message the message to remove
   */
  async deleteMessage({
    raw
  }: TransportMessage<NatsTransportMessage>): Promise<void> {
    await this.settler.ack(raw)
  }

  /**
   * Has NATS deliver a message again after `delay`, with one more failed attempt. It does nothing if NATS may have delivered it
   * again already.
   * @param message the message to return
   * @param delay how long until it can be received again, in milliseconds
   * @throws MessageNotSendable if NATS wouldn't take the copy to retry it with, or the queue was deleted
   */
  async returnMessage(
    { raw }: TransportMessage<unknown>,
    delay: Milliseconds
  ): Promise<void> {
    try {
      await this.settler.returnAfter(raw as NatsTransportMessage, delay)
    } catch (error) {
      if (error instanceof ResourcesNotProvisioned) {
        // Nothing would deliver it again if it came from there, so it's dead-lettered
        throw new MessageNotSendable(
          'a received message',
          'NatsTransport',
          `the queue to retry it in is gone: ${error.message}`,
          error.help
        )
      }
      throw error
    }
  }

  /**
   * Has NATS deliver a message again after `delay`, unhandled, with the same failed attempts and abandoned deliveries
   * @param message the message to put back
   * @param delay how long until it can be received again, in milliseconds
   */
  async setAside(
    { raw }: TransportMessage<unknown>,
    delay: Milliseconds
  ): Promise<void> {
    await this.settler.setAside(raw as NatsTransportMessage, delay)
  }

  /**
   * Leaves a message that's being handled with this process for another `leaseMs`
   * @param message the message to renew
   * @returns whether that was confirmed while NATS certainly hadn't delivered it again. Once it may have, it isn't renewed any
   * more.
   * @throws any error if the server didn't confirm it, but may still have left it with this process
   */
  async renewLease({ raw }: TransportMessage<unknown>): Promise<boolean> {
    return this.settler.renew(raw as NatsTransportMessage)
  }

  /**
   * Moves a message to the dead letters, with its failure in a `bus-failure` header. It does nothing if NATS may have
   * delivered it again already.
   * @param transportMessage the message to dead-letter
   * @param failure why and where it failed
   * @throws MessageNotSendable if the message leaves no room for that. Only a message that no bus sent can.
   */
  async fail(
    transportMessage: TransportMessage<unknown>,
    failure: MessageFailure
  ): Promise<void> {
    await this.settler.deadLetter(
      transportMessage.raw as NatsTransportMessage,
      failure
    )
  }

  /**
   * Stops receiving and closes the connection
   * @param options once its signal is aborted, it closes the connection without waiting for the server
   */
  async dispose(options?: DisposeOptions): Promise<void> {
    await closeOrDestroy(
      async () => {
        await this.receiver.stop()
        await this.connection.close()
      },
      () => this.connection.destroy(),
      options?.signal
    )
  }

  private async sendToHandlers(
    message: Message,
    messageAttributes: MessageAttributes | undefined,
    sendOptions: TransportSendOptions | undefined
  ): Promise<void> {
    await this.write(
      {
        subject: this.names.messageSubject(message.$name),
        target: { stream: this.names.messagesStream }
      },
      message,
      messageAttributes,
      sendOptions
    )
  }

  private async write(
    to: Pick<NatsWrite, 'subject' | 'target'>,
    message: Message,
    messageAttributes: MessageAttributes | undefined,
    sendOptions: TransportSendOptions | undefined
  ): Promise<void> {
    const headers = toNatsHeaders(
      message.$name,
      messageAttributes,
      sendOptions?.headers ?? {}
    )
    const body = this.coreDependencies.messageSerializer.serialize(message)
    assertPayloadFits(message.$name, headers, body, this.connection.maxPayload)
    await this.publisher.write({
      ...to,
      messageName: message.$name,
      body,
      headers,
      // Not the messageId: NATS would drop a message that's sent again on purpose, or another one that has the same
      id: randomUUID(),
      timeoutMs: sendOptions?.timeoutMs
    })
  }
}
