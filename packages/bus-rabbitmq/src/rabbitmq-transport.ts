import {
  CoreDependencies,
  createMessageFailure,
  DEFAULT_DEAD_LETTER_QUEUE_NAME,
  FAILURE_HEADER,
  Logger,
  MessageFailure,
  Milliseconds,
  ProvisionedResource,
  ProvisioningPlan,
  PruneResourcesMissing,
  PruningPlan,
  ResourcesNotProvisioned,
  serializeError,
  Transport,
  TransportConnectionOptions,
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
  Channel,
  ChannelModel,
  ConfirmChannel,
  connect,
  ConsumeMessage,
  GetMessage,
  IllegalOperationError,
  Options,
  Message as RabbitMqMessage,
  RecoveringChannelModel
} from 'amqplib'
import { EventEmitter } from 'events'
import { randomUUID } from 'node:crypto'
import { assertOptionsSendable } from './assert-sendable'
import {
  DEAD_LETTER_PENDING_HEADER,
  DROPPED_HEADERS_HEADER,
  FAILED_ATTEMPTS_HEADER,
  isBrokerHeader
} from './copy-headers'
import {
  RabbitMqConnectionRecoveryFailed,
  RabbitMqManagementUrlMissing,
  RabbitMqResourceCheckRefused
} from './error'
import { RabbitMqConnectionRecoveryConfiguration } from './rabbitmq-connection-recovery-configuration'
import {
  RabbitMqManagementBinding,
  RabbitMqManagementClient
} from './rabbitmq-management-client'
import { RabbitMqMessageCopier } from './rabbitmq-message-copier'
import {
  DEFAULT_EXCHANGE,
  MAX_UNCONFIRMED,
  OutgoingRabbitMqMessage,
  RabbitMqPublisher,
  TopologyRefusal
} from './rabbitmq-publisher'
import { RabbitMqTransportConfiguration } from './rabbitmq-transport-configuration'
import { MAX_RETRY_DELAY, toRetryQueueDelay } from './retry-delay'
import { settleBy } from './settle-by'

/**
 * Carries `sentAt`, because the AMQP `timestamp` property only has second precision
 */
const SENT_AT_HEADER = 'sentAt'

/**
 * The AMQP headers the transport or the broker writes, which outgoing middleware can't set. The transport reads
 * `x-death` to count attempts, so a value set by a client would break retries.
 */
const RESERVED_HEADERS = new Set([
  'attributes',
  'stickyAttributes',
  SENT_AT_HEADER,
  FAILED_ATTEMPTS_HEADER,
  FAILURE_HEADER,
  DROPPED_HEADERS_HEADER,
  DEAD_LETTER_PENDING_HEADER
])

/**
 * Checks that no header set by outgoing middleware is one the transport writes itself
 * @throws TransportHeaderReserved if one is
 */
const assertHeadersNotReserved = (headers: TransportHeaders): void => {
  const reservedHeader = Object.keys(headers).find(
    name => RESERVED_HEADERS.has(name) || isBrokerHeader(name)
  )
  if (reservedHeader) {
    throw new TransportHeaderReserved(reservedHeader, 'RabbitMqTransport')
  }
}

/**
 * Writes the attributes and native headers of a message being sent as AMQP properties and headers
 * @throws TransportHeaderReserved if a native header has a name the transport or broker writes
 * @throws MessageNotSendable if amqplib or the broker would refuse them
 */
const toPublishOptions = (
  messageName: string,
  attributes: MessageAttributes,
  nativeHeaders: TransportHeaders
): Options.Publish => {
  assertHeadersNotReserved(nativeHeaders)
  const options: Options.Publish = {
    correlationId: attributes.correlationId,
    replyTo: attributes.replyTo,
    // The bus always sets a messageId. This only covers the transport being called directly
    messageId: attributes.messageId ?? randomUUID(),
    headers: {
      ...nativeHeaders,
      [SENT_AT_HEADER]: attributes.sentAt,
      attributes: attributes.attributes
        ? JSON.stringify(attributes.attributes)
        : undefined,
      stickyAttributes: attributes.stickyAttributes
        ? JSON.stringify(attributes.stickyAttributes)
        : undefined
    }
  }
  assertOptionsSendable(messageName, options, attributes, nativeHeaders)
  return options
}

/**
 * The delay of every retry queue a message can wait in: each power of two from 1 ms up to the longest delay
 * RabbitMQ accepts
 */
const RETRY_QUEUE_DELAYS: Milliseconds[] = Array.from(
  { length: Math.log2(toRetryQueueDelay(MAX_RETRY_DELAY)) + 1 },
  (_, exponent) => 2 ** exponent
)

/**
 * The AMQP reply code of a channel the broker closed because an exchange or queue doesn't exist
 */
const NOT_FOUND = 404

/**
 * The AMQP reply code of a channel the broker closed because the user has no permission for what it did
 */
const ACCESS_REFUSED = 403

/**
 * The AMQP reply codes of a refused declare or bind that passes only once somebody fixes the cause: no permission, a
 * queue that's exclusive to another connection, and one that exists with other arguments. Any other can pass on its own,
 * such as a 404 while the node that has the queue is down.
 */
const LASTING_REFUSALS = [ACCESS_REFUSED, 405, 406]

/**
 * Whether the broker closed a channel because the exchange or queue it was checked for doesn't exist
 */
const isNotFound = (error: unknown): boolean =>
  (error as { code?: unknown } | undefined)?.code === NOT_FOUND

/**
 * Whether the broker closed a channel because the user has no permission on the exchange or queue it was checked for
 */
const isAccessRefused = (error: unknown): boolean =>
  (error as { code?: unknown } | undefined)?.code === ACCESS_REFUSED

/**
 * Whether the broker closed a channel because it refused what was done on it. Only its errors have a numeric code.
 */
const isRefused = (error: unknown): error is Error & { code: number } =>
  typeof (error as { code?: unknown } | undefined)?.code === 'number'

/**
 * Whether a request failed because its channel or connection was lost, rather than because the broker refused it
 */
const isChannelLost = (error: unknown): boolean =>
  error instanceof IllegalOperationError ||
  (error instanceof Error && error.message.startsWith('Channel ended'))

/**
 * Checks that a new connection stays open for a round trip. amqplib only listens for it to close a moment after it opens,
 * so if the broker closes it in the same read, amqplib keeps it and never reconnects.
 * @throws if it closed, so that amqplib connects again
 */
const assertConnectionOpen = async (
  connection: ChannelModel
): Promise<void> => {
  let isClosed = false
  connection.once('close', () => (isClosed = true))
  // Nothing else listens yet, and an error without a listener crashes the process
  connection.on('error', () => undefined)
  // Fails if it had already closed
  const channel = await connection.createChannel()
  channel.on('error', () => undefined)
  // Not awaited, since it never settles if the connection is lost meanwhile
  channel.close().catch(() => undefined)
  if (isClosed) {
    throw new Error('RabbitMQ closed the connection as it was opened')
  }
}

/**
 * Escapes a name for a RabbitMQ permission regular expression
 */
const escapeRegExp = (name: string): string =>
  name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * A RabbitMQ permission regular expression that matches exactly the given names, or nothing
 */
const matchExactly = (names: string[]): string =>
  names.length ? `^(${[...new Set(names)].map(escapeRegExp).join('|')})$` : '^$'

/**
 * An exchange or queue the transport declares
 */
interface RabbitMqResource {
  kind: 'exchange' | 'queue'
  name: string
}

/**
 * A queue the transport declares, with the exact AMQP arguments it's declared with. RabbitMQ refuses to declare an
 * existing queue with different arguments, so the plan lists these as they are, for queues declared another way.
 */
interface RabbitMqQueue {
  name: string
  durable: boolean
  arguments: { [argument: string]: string | number }
}

/**
 * Everything the transport declares for a bus
 */
interface RabbitMqTopology {
  /**
   * A fanout exchange for each message the bus handles or sends, and each external topic it handles
   */
  messageExchanges: string[]
  /**
   * The message exchanges bound to the service queue, unless the transport only sends
   */
  handledExchanges: string[]
  /**
   * Whether the transport only sends, so it declares no queue
   */
  sendOnly: boolean
  /**
   * Whether the bus may send any message, such as a scheduler, so it needs to publish to any exchange
   */
  sendsAnyMessage: boolean
}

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
 * The longest `stop()` waits for the broker to confirm it cancelled the consumer, a stored message waits for its confirm
 * after that, and `disconnect()` waits for a broker that's reading. A broker that's low on memory or disk stops reading from connections
 * that publish, so it may not answer until that's cleared.
 */
const STOP_TIMEOUT_MS: Milliseconds = 5_000

/**
 * The least time a copy of a received message gets to be confirmed once the transport is stopping
 */
const MIN_COPY_MS: Milliseconds = 1_000

/**
 * How often an error is logged while it repeats
 */
const REPEATED_ERROR_INTERVAL_MS: Milliseconds = 60_000

/**
 * Swallows the error amqplib throws when closing a channel or connection that's already closing or
 * has been lost
 */
const ignoreIllegalOperation = (error: unknown): void => {
  if (!(error instanceof IllegalOperationError)) {
    throw error
  }
}

/**
 * The errors that can repeat
 */
const TOPOLOGY_REFUSED = 'topology-refused'
const NOT_RECEIVING = 'not-receiving'

enum ConsumptionQueueEvent {
  Pushed = 'pushed',
  Stopped = 'stopped'
}

enum ChannelEvent {
  Opened = 'opened',
  RecoveryFailed = 'recovery-failed'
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
  private connection: ChannelModel | RecoveringChannelModel | undefined
  /**
   * The open channel, or undefined while it's being reopened after being lost
   */
  private channel: Channel | undefined
  private assertedExchanges: { [key: string]: boolean } = {}
  private assertedRetryQueues = new Set<string>()
  /**
   * The exchanges and queues found to exist when the bus didn't provision at startup, so each is only checked once
   */
  private readonly checkedResources = new Set<string>()
  /**
   * The check or declare in progress for each exchange, which every send that needs it shares
   */
  private readonly exchangeChecks = new Map<string, Promise<void>>()
  /**
   * What the bus provisioned at startup with `withAutoProvision()`, declared again when the channel is reopened.
   * Without it the transport declares nothing at runtime.
   */
  private provisionedTopology: RabbitMqTopology | undefined
  /**
   * Set while the topology's queues or bindings may be missing, so messages that need them aren't sent: from when the
   * broker cancels the consumer or refuses to declare the topology again, until it accepts it
   */
  private topologyRefusal: TopologyRefusal | undefined
  private isRecoveringTopology = false
  /**
   * When each error that can repeat was last logged
   */
  private readonly loggedAt = new Map<string, number>()
  /**
   * Whether to check exchanges and queues exist, at startup and before they're first used. Off with
   * `withResourceVerification(false)`, so the transport needs no permission to check them.
   */
  private verifyResources = true

  private deadLetterQueue: string
  private retryQueue: string
  private retryQueueExchange: string
  private serviceQueueExchange: string

  private coreDependencies: CoreDependencies
  private logger: Logger

  private consumptionQueue: ConsumeMessage[] = []
  private consumptionQueueEvents = new EventEmitter()
  private persistentMessages: boolean

  private connectionRecovery: Required<RabbitMqConnectionRecoveryConfiguration>
  /**
   * Sends messages on a channel of its own. Each connection has a new one.
   */
  private publisher: RabbitMqPublisher
  /**
   * Copies the messages that are retried or dead-lettered
   */
  private copier: RabbitMqMessageCopier
  // Tests shorten these
  private stopTimeoutMs = STOP_TIMEOUT_MS
  private maxUnconfirmed = MAX_UNCONFIRMED
  private concurrency = 1
  private isStarted = false
  private isDisconnecting = false
  /**
   * Aborted when the transport stops, and replaced when it starts again
   */
  private stopping = new AbortController()
  private stoppedAt = 0
  /**
   * Runs until messages can't wait for the topology any longer, once the transport stops
   */
  private stopTimeout: NodeJS.Timeout | undefined
  private isStopOverdue = false
  /**
   * Whether it had a consumer when it stopped, so the service queue was there and takes messages back
   */
  private wasConsuming = false
  /**
   * The copies being made of messages that were received but not read, as their queue may be missing
   */
  private unreadCopies: Promise<void>[] = []
  private isRecoveringChannel = false
  private recoveryFailure: RabbitMqConnectionRecoveryFailed | undefined
  /**
   * Ends each wait before a recovery attempt. The channel and the consumer can be waiting at the same time.
   */
  private readonly recoveryDelays = new Set<() => void>()
  private readonly channelEvents = new EventEmitter()
  private readonly closedChannels = new WeakSet<Channel>()
  /**
   * How many times the connection was made, to tell whether it was lost during a wait
   */
  private connectionCount = 0
  /**
   * The channels that were replaced while messages received on them were being handled. Each is closed once they're
   * settled.
   */
  private readonly retiredChannels = new Set<Channel>()
  /**
   * How many messages received on each channel aren't settled
   */
  private readonly unsettledCounts = new WeakMap<Channel, number>()
  /**
   * The consumer of the service queue, or undefined when stopped or after the broker cancelled it
   */
  private consumer: { channel: Channel; tag: string } | undefined
  /**
   * The recovery of the consumer that's in progress, if any. Another one replaces it, and stopping ends it.
   */
  private consumerRecovery: symbol | undefined
  /**
   * The channel each message was received on. Acks are only valid on that channel.
   */
  private readonly messageChannels = new WeakMap<RabbitMqMessage, Channel>()

  /**
   * The name of the service queue, from `queueName`
   */
  readonly endpointName: string

  constructor(private readonly configuration: RabbitMqTransportConfiguration) {
    this.endpointName = configuration.queueName
    this.deadLetterQueue =
      configuration.deadLetterQueueName || DEFAULT_DEAD_LETTER_QUEUE_NAME
    this.retryQueue = `${configuration.queueName}-retry`
    this.retryQueueExchange = `${configuration.queueName}-retry`
    this.serviceQueueExchange = configuration.queueName
    this.persistentMessages = configuration.persistentMessages ?? true
    this.connectionRecovery = {
      ...DEFAULT_CONNECTION_RECOVERY,
      ...configuration.connectionRecovery
    }
  }

  prepare(coreDependencies: CoreDependencies): void {
    this.coreDependencies = coreDependencies
    this.logger = coreDependencies.loggerFactory(
      '@node-ts/bus-rabbitmq:rabbitmq-transport'
    )
    this.copier = new RabbitMqMessageCopier(
      {
        publishCopy: async (copy, isNeeded) =>
          this.publisher.publishCopy(copy, isNeeded),
        canSettle: message => {
          const channel = this.messageChannels.get(message) ?? this.channel
          return !!channel && this.isChannelOpen(channel)
        },
        settle: (message, action, settle) =>
          this.settleMessage(message, action, settle),
        prepareRetryQueue: async (message, queue) =>
          this.prepareRetryQueue(message, queue),
        forgetQueue: queue => {
          this.assertedRetryQueues.delete(queue)
          this.checkedResources.delete(`queue:${queue}`)
        },
        declaresQueues: () => !!this.provisionedTopology,
        restoreQueues: async () => {
          try {
            await this.restoreServiceQueue()
          } catch {
            // The service queue's settings mustn't keep messages from being dead-lettered
            await this.declareDeadLetterQueue()
          }
        },
        pauseUnlessStopped: async delay =>
          this.waitFor(delay, this.stopping.signal),
        stopSignal: () => this.stopping.signal,
        stopDeadline: startedAt =>
          this.topologyRefusal
            ? // A copy that waits for the topology is replaced by another at the deadline, which needs time too
              Math.max(
                this.stoppedAt + 2 * this.stopTimeoutMs,
                startedAt + this.stopTimeoutMs
              )
            : Math.max(
                this.stoppedAt + this.stopTimeoutMs,
                startedAt + MIN_COPY_MS
              ),
        mayLoseOriginals: () =>
          this.stopping.signal.aborted && this.isQueueInDoubt()
      },
      {
        serviceQueue: this.configuration.queueName,
        deadLetterQueue: this.deadLetterQueue,
        retryQueue: this.retryQueue
      },
      this.logger
    )
  }

  async connect(options: TransportConnectionOptions): Promise<void> {
    this.logger.info('Connecting to RabbitMQ...')
    this.concurrency = options.concurrency
    this.isDisconnecting = false
    this.recoveryFailure = undefined
    this.topologyRefusal = undefined
    this.publisher = new RabbitMqPublisher(
      async () => this.openPublishChannel(),
      this.logger,
      {
        maxUnconfirmed: this.maxUnconfirmed,
        topologyRefusal: message => this.topologyRefusalFor(message)
      }
    )
    this.connection = await this.openConnection()
    const channel = await this.openChannel()
    if (channel) {
      this.channel = channel
    } else {
      void this.recoverChannel()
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
    if (!options.autoProvision) {
      this.provisionedTopology = undefined
    }
    this.verifyResources = options.verifyResources
    if (options.verifyResources) {
      const resources = this.listResources(this.planTopology(options))
      const missingResources = await this.findMissingResources(resources)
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
    const topology = this.planTopology(options)
    const plan: ProvisioningPlan = {
      adapter: 'RabbitMqTransport',
      resources: this.describeTopology(topology),
      runtimePermissions: {
        format: 'rabbitmq-permissions',
        document: this.runtimePermissions(topology)
      }
    }
    if (options.dryRun) {
      return plan
    }

    this.logger.info('Provisioning RabbitMQ exchanges and queues', {
      resources: plan.resources.length
    })
    const channel = await this.getChannel()
    await this.declareTopology(channel, topology)
    // Declared again if the channel is reopened, in case the broker lost them
    this.provisionedTopology = topology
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
    const plan: PruningPlan = {
      adapter: 'RabbitMqTransport',
      resources: [],
      removed: [],
      failed: [],
      notFound: []
    }
    // A send-only transport has no queue, so nothing is bound to anything
    if (options.sendOnly) {
      return plan
    }
    const { managementUrl, connectionString, queueName } = this.configuration
    if (!managementUrl) {
      throw new RabbitMqManagementUrlMissing(queueName)
    }
    const management = this.createManagementClient(
      managementUrl,
      connectionString
    )
    const handledExchanges = new Set(
      this.planTopology(options).handledExchanges
    )
    const bindings = await management.getQueueBindings(queueName)
    if (!bindings && !options.allowMissing) {
      throw new PruneResourcesMissing('RabbitMqTransport', [
        `RabbitMQ queue ${queueName} on the vhost of connectionString`
      ])
    }
    const boundExchanges = new Set(bindings?.map(({ source }) => source))
    const describeMissing = (exchanges: Iterable<string>, note = '') =>
      [...exchanges]
        .filter(exchange => !boundExchanges.has(exchange))
        .map(exchange => `RabbitMQ binding ${exchange} -> ${queueName}${note}`)
    const missing = [
      ...(options.allowMissing ? [] : describeMissing(handledExchanges)),
      ...describeMissing(options.keep, ' (to keep)')
    ]
    if (missing.length) {
      throw new PruneResourcesMissing('RabbitMqTransport', missing)
    }
    if (!bindings) {
      this.logger.warn(
        "The service queue doesn't exist on the vhost of connectionString, so it has no bindings to prune",
        { queueName }
      )
      plan.notFound = options.only ? this.approvedBindings(options.only) : []
      return plan
    }
    const candidates = bindings.filter(
      binding =>
        this.isBusShapedBinding(binding) &&
        !handledExchanges.has(binding.source) &&
        !options.keep.includes(binding.source)
    )
    const exchanges = await Promise.all(
      candidates.map(async ({ source }) => management.getExchange(source))
    )
    const orphanedExchanges = [
      ...new Set(
        candidates
          .filter((_, index) => exchanges[index]?.type === 'fanout')
          .map(({ source }) => source)
      )
    ]
    const toResource = (exchange: string): ProvisionedResource => ({
      type: 'rabbitmq-binding',
      name: `${exchange} -> ${queueName}`,
      properties: { exchange, queue: queueName, routingKey: '' }
    })

    if (options.only) {
      const approved = this.approvedBindings(options.only)
      const approvedExchanges = new Set(
        approved.map(({ properties }) => properties!.exchange as string)
      )
      plan.resources = orphanedExchanges
        .filter(exchange => approvedExchanges.has(exchange))
        .map(toResource)
      plan.notFound = approved.filter(
        ({ properties }) =>
          !orphanedExchanges.includes(properties!.exchange as string)
      )
      const unapproved = orphanedExchanges.length - plan.resources.length
      if (unapproved) {
        this.logger.warn(
          "Leaving bindings the bus no longer needs that weren't approved, since they were found after the approved list was made. Prune again to remove them.",
          { queueName, bindings: unapproved }
        )
      }
    } else {
      plan.resources = orphanedExchanges.map(toResource)
    }
    if (!options.apply || !plan.resources.length) {
      return plan
    }

    this.logger.info('Removing bindings the bus no longer needs', {
      queueName,
      exchanges: plan.resources.map(({ properties }) => properties!.exchange)
    })
    for (const resource of plan.resources) {
      try {
        await this.unbindFromExchange(resource.properties!.exchange as string)
        plan.removed.push(resource)
      } catch (error) {
        this.logger.error('Unbinding exchange from queue failed', {
          exchange: resource.properties!.exchange,
          queueName,
          error: serializeError(error)
        })
        plan.failed.push({ resource, error })
      }
    }
    return plan
  }

  /**
   * Unbinds the service queue from an exchange, on a channel of its own, since the broker closes a channel whose
   * unbind it refuses
   */
  private async unbindFromExchange(exchange: string): Promise<void> {
    const { queueName } = this.configuration
    this.logger.info('Unbinding exchange from queue', { exchange, queueName })
    const channel = await this.connection!.createChannel()
    channel.on('error', error =>
      this.logger.warn('RabbitMQ channel error while pruning', {
        exchange,
        error: serializeError(error)
      })
    )
    try {
      await channel.unbindQueue(queueName, exchange, '')
    } finally {
      await channel.close().catch(() => undefined)
    }
  }

  /**
   * The approved resources that are bindings of the service queue
   */
  private approvedBindings(only: ProvisionedResource[]): ProvisionedResource[] {
    return only.filter(
      ({ type, properties }) =>
        type === 'rabbitmq-binding' &&
        properties?.queue === this.configuration.queueName &&
        typeof properties.exchange === 'string'
    )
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
   * Whether a binding is to the service queue, and shaped like those `provision()` makes from a message's exchange:
   * from a named exchange other than the queue's own, with an empty routing key and no arguments
   */
  private isBusShapedBinding(binding: RabbitMqManagementBinding): boolean {
    return (
      binding.destination_type === 'queue' &&
      binding.destination === this.configuration.queueName &&
      binding.source !== DEFAULT_EXCHANGE &&
      binding.source !== this.serviceQueueExchange &&
      binding.routing_key === '' &&
      Object.keys(binding.arguments ?? {}).length === 0
    )
  }

  /**
   * Waits for the broker to confirm what it was sent, then closes the connection. Sends that can't be written any more
   * reject, as does every send after this.
   *
   * It waits a few seconds at most, unless the broker has stopped reading from the connection because it's low on memory
   * or disk. Closing the connection would then lose what was sent, so it waits until the broker reads again.
   */
  async disconnect(): Promise<void> {
    await Promise.all(this.unreadCopies)
    this.unreadCopies = []
    clearTimeout(this.stopTimeout)
    this.isDisconnecting = true
    this.recoveryDelays.forEach(endDelay => endDelay())
    const deadline =
      (await this.publisher?.close(this.stopTimeoutMs)) ?? Date.now()
    if (!this.publisher?.isBlocked) {
      const channels = [this.channel, ...this.retiredChannels].filter(
        channel => channel && this.isChannelOpen(channel)
      )
      // Flushes their acks
      await settleBy(
        Promise.all(
          channels.map(async channel =>
            channel!.close().catch(ignoreIllegalOperation)
          )
        ),
        deadline
      )
    }
    if (this.connection) {
      await settleBy(
        this.connection.close().catch(ignoreIllegalOperation),
        deadline
      )
    }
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
    this.isStarted = true
    this.stopping = new AbortController()
    clearTimeout(this.stopTimeout)
    this.isStopOverdue = false
    this.wasConsuming = false
    this.publisher.limitSends(undefined)
    const channel = await this.getChannel()
    try {
      if (!(await this.serviceQueueExists())) {
        if (this.connectionRecovery.enabled) {
          // It retries in the background and logs its own errors
          void this.recoverConsumer()
          return
        }
        await this.restoreServiceQueue()
      }
      await this.consume(channel)
    } catch (error) {
      // A lost channel resumes consuming once it's reopened
      if (this.isChannelOpen(channel)) {
        this.isStarted = false
        throw error
      }
    }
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
    this.isStarted = false
    this.stoppedAt = Date.now()
    this.stopping.abort()
    clearTimeout(this.stopTimeout)
    // Before the publisher's limit, so that it doesn't warn that it waits for these
    this.stopTimeout = setTimeout(() => {
      this.isStopOverdue = true
      this.publisher.topologyChanged()
    }, this.stopTimeoutMs)
    // Whatever waits for it needs the connection, which keeps the process running
    this.stopTimeout.unref()
    this.publisher.limitSends(this.stopTimeoutMs)
    const consumer = this.consumer
    this.wasConsuming = !!consumer
    // Cleared before waiting, so a start() in the meantime makes a consumer of its own
    this.consumer = undefined
    this.consumerRecovery = undefined
    // Tell the .consume() subscription to exit
    this.consumptionQueueEvents.emit(ConsumptionQueueEvent.Stopped)
    const stopped = this.cancelConsumer(consumer)
    let timeout: NodeJS.Timeout | undefined
    const timedOut = new Promise<void>(resolve => {
      timeout = setTimeout(() => {
        this.logger.warn(
          'RabbitMQ did not confirm in time that it cancelled the consumer, so the transport stopped without waiting. The broker may be low on memory or disk',
          { queueName: this.configuration.queueName }
        )
        resolve()
      }, this.stopTimeoutMs)
    })
    try {
      await Promise.race([stopped, timedOut])
    } finally {
      clearTimeout(timeout)
    }
  }

  /**
   * Cancels a consumer, if there is one, then returns the messages that weren't read
   */
  private async cancelConsumer(
    consumer: { channel: Channel; tag: string } | undefined
  ): Promise<void> {
    if (consumer) {
      try {
        await consumer.channel.cancel(consumer.tag)
      } catch (error) {
        // The channel was lost, which ends its consumer too
        this.logger.debug('Could not cancel the RabbitMQ consumer', {
          error: serializeError(error)
        })
      }
    }
    // The broker can deliver messages until it confirms the cancel, so they're only returned now
    this.returnUnreadMessages()
  }

  /**
   * Returns the messages that were received but not read to the queue, other than those of the current consumer, which
   * a start() during stop() makes. If the queue may be missing, they're copied elsewhere instead.
   */
  private returnUnreadMessages(): void {
    const isCurrent = (message: ConsumeMessage) =>
      message.fields.consumerTag === this.consumer?.tag
    const unreadMessages = this.consumptionQueue.filter(
      message => !isCurrent(message)
    )
    this.consumptionQueue = this.consumptionQueue.filter(isCurrent)
    if (this.isQueueInDoubt()) {
      this.unreadCopies.push(
        ...unreadMessages.map(async message => this.keepUnread(message))
      )
      return
    }
    for (const message of unreadMessages) {
      const channel = this.messageChannels.get(message)
      try {
        channel?.nack(message, false, true)
        this.countSettled(channel)
      } catch (error) {
        // The broker redelivers the messages of a closed channel itself
        ignoreIllegalOperation(error)
      }
    }
  }

  /**
   * Whether the service queue may be missing, or not be the one that messages were received from, so that returning them to
   * it could lose them. It's there while it's consumed from.
   */
  private isQueueInDoubt(): boolean {
    return !!this.topologyRefusal && !this.consumer && !this.wasConsuming
  }

  /**
   * Copies a message that wasn't read to another queue, without counting an attempt
   */
  private async keepUnread(message: ConsumeMessage): Promise<void> {
    try {
      if (!(await this.copier.deadLetterIfPending(message))) {
        await this.copier.retry(message, 0, this.getFailedAttempts(message))
      }
    } catch (error) {
      this.logger.error('Could not keep a message that was not handled', {
        messageId: message.properties.messageId,
        error: serializeError(error)
      })
    }
  }

  /**
   * Waits for the next consumed message
   * @returns undefined if the transport stops first
   */
  private async receiveMessage(): Promise<ConsumeMessage | undefined> {
    return new Promise<ConsumeMessage | undefined>(resolve => {
      const message = this.consumptionQueue.shift()
      if (message) {
        resolve(message)
        return
      }

      // No messages immediately available, so wait for one to be received
      const messageConsumedCallback = () => {
        const maybeMessage = this.consumptionQueue.shift()
        if (maybeMessage) {
          unsubscribe()
          resolve(maybeMessage)
        }
      }

      const messageStoppedCallback = () => {
        unsubscribe()
        resolve(undefined)
      }

      const unsubscribe = () => {
        this.consumptionQueueEvents.off(
          ConsumptionQueueEvent.Pushed,
          messageConsumedCallback
        )
        this.consumptionQueueEvents.off(
          ConsumptionQueueEvent.Stopped,
          messageStoppedCallback
        )
      }

      this.consumptionQueueEvents.on(
        ConsumptionQueueEvent.Pushed,
        messageConsumedCallback
      )
      this.consumptionQueueEvents.on(
        ConsumptionQueueEvent.Stopped,
        messageStoppedCallback
      )
    })
  }

  /**
   * Waits for the next consumed message. A message that can't be parsed is sent to the dead letter
   * queue and acked, and undefined is returned. A dead letter that waits for its queue is sent there again, and the next
   * message is read.
   */
  async readNextMessage(): Promise<
    TransportMessage<RabbitMqMessage> | undefined
  > {
    let rabbitMessage = await this.receiveMessage()
    while (
      rabbitMessage &&
      (await this.copier.deadLetterIfPending(rabbitMessage))
    ) {
      // Returning undefined while started would make the worker sleep before it reads the next. Once stopped, waiting
      // for another would never end.
      rabbitMessage = this.isStarted ? await this.receiveMessage() : undefined
    }
    if (!rabbitMessage) {
      return undefined
    }

    try {
      return this.toTransportMessage(rabbitMessage)
    } catch (error) {
      // Parsing fails the same way on every delivery, so retrying can't help, and leaving the
      // message unsettled would hold a prefetch slot forever
      this.logger.warn(
        'Could not parse message. It will be sent to the dead letter queue',
        {
          messageId: rabbitMessage.properties.messageId,
          deadLetterQueue: this.deadLetterQueue,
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

  private toTransportMessage(
    rabbitMessage: ConsumeMessage
  ): TransportMessage<RabbitMqMessage> {
    const payloadStr = rabbitMessage.content.toString('utf8')
    const payload =
      this.coreDependencies.messageSerializer.deserialize(payloadStr)

    const sentAt: unknown = rabbitMessage.properties.headers?.[SENT_AT_HEADER]
    const replyTo: unknown = rabbitMessage.properties.replyTo
    const attributes = {
      correlationId: rabbitMessage.properties.correlationId as
        string | undefined,
      messageId: rabbitMessage.properties.messageId as string | undefined,
      sentAt: typeof sentAt === 'string' ? sentAt : undefined,
      ...(typeof replyTo === 'string' && replyTo ? { replyTo } : {}),
      attributes:
        rabbitMessage.properties.headers &&
        rabbitMessage.properties.headers.attributes
          ? (JSON.parse(
              rabbitMessage.properties.headers.attributes as string
            ) as MessageAttributeMap)
          : {},
      stickyAttributes:
        rabbitMessage.properties.headers &&
        rabbitMessage.properties.headers.stickyAttributes
          ? (JSON.parse(
              rabbitMessage.properties.headers.stickyAttributes as string
            ) as MessageAttributeMap)
          : {}
    } as unknown as MessageAttributes

    return {
      id: rabbitMessage.properties.messageId as string,
      domainMessage: payload,
      raw: rabbitMessage,
      attributes,
      failedAttempts: this.getFailedAttempts(rabbitMessage)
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
    this.settleMessage(message.raw, 'deleted', channel =>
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
      await this.ensureRetryQueue(retryQueue)
    } catch (error) {
      const channel = this.messageChannels.get(message) ?? this.channel
      // A closed channel is logged as stale when settling the message
      if (channel && this.isChannelOpen(channel) && !isChannelLost(error)) {
        throw error
      }
    }
  }

  /**
   * Counts how many times handling a message has failed before this attempt
   */
  private getFailedAttempts(message: RabbitMqMessage): number {
    const headers = message.properties.headers
    const failedAttempts: unknown = headers?.[FAILED_ATTEMPTS_HEADER]
    // Messages returned by earlier versions were counted by the broker as they passed through the retry exchange.
    // A sender can set either header to anything.
    const deaths: unknown = headers?.['x-death']
    const legacyFailedAttempts: unknown = Array.isArray(deaths)
      ? deaths.find(death => death?.exchange === this.retryQueueExchange)?.count
      : undefined
    return Math.max(
      0,
      ...[failedAttempts, legacyFailedAttempts].filter(
        (count): count is number => Number.isFinite(count)
      )
    )
  }

  /**
   * Declares a retry queue the first time it's used, when the bus provisioned at startup, or otherwise checks once
   * that it exists, since the broker silently drops a message sent to a queue that doesn't
   * @throws ResourcesNotProvisioned if the bus didn't provision at startup and the queue doesn't exist
   */
  private async ensureRetryQueue(retryQueue: string): Promise<void> {
    if (!this.provisionedTopology) {
      await this.ensureExists({ kind: 'queue', name: retryQueue })
      return
    }
    if (!this.assertedRetryQueues.has(retryQueue)) {
      await this.declareOrCheck({ kind: 'queue', name: retryQueue }, channel =>
        this.assertRetryQueue(channel, retryQueue)
      )
      this.assertedRetryQueues.add(retryQueue)
    }
  }

  /**
   * Declares the dead letter queue without the rest of the topology
   */
  private async declareDeadLetterQueue(): Promise<void> {
    const definition = this.queueDefinitions().find(
      ({ name }) => name === this.deadLetterQueue
    )!
    await this.declareOrCheck(
      { kind: 'queue', name: definition.name },
      async channel => this.assertQueue(channel, definition)
    )
  }

  /**
   * Declares a retry queue that dead-letters expired messages back to the service queue
   */
  private async assertRetryQueue(
    channel: Channel,
    retryQueue: string
  ): Promise<void> {
    if (this.assertedRetryQueues.has(retryQueue)) {
      return
    }
    this.logger.debug('Asserting retry queue', { retryQueue })
    await this.assertQueue(channel, this.retryQueueDefinition(retryQueue))
    this.assertedRetryQueues.add(retryQueue)
  }

  /**
   * Declares an exchange or queue on a channel of its own, since the broker closes the channel of a refused one. If the
   * user may no longer declare it, it's enough that it exists.
   * @throws the broker's error if it's refused
   */
  private async declareOrCheck(
    resource: RabbitMqResource,
    declare: (channel: Channel) => Promise<void>
  ): Promise<void> {
    const channel = await this.openCheckChannel()
    try {
      await declare(channel)
    } catch (error) {
      if (
        !isAccessRefused(error) ||
        (await this.findMissingResources([resource])).length
      ) {
        throw error
      }
    } finally {
      this.abandonChannel(channel)
    }
  }

  /**
   * Checks once that an exchange or queue exists, on a channel of its own, since the broker closes the channel a
   * missing one is checked on. Nothing is checked when resources aren't verified.
   * @throws ResourcesNotProvisioned if it doesn't
   * @throws RabbitMqResourceCheckRefused if the user has no permission to check it
   */
  private async ensureExists(resource: RabbitMqResource): Promise<void> {
    const key = `${resource.kind}:${resource.name}`
    if (!this.verifyResources || this.checkedResources.has(key)) {
      return
    }
    const [missing] = await this.findMissingResources([resource])
    if (missing) {
      throw new ResourcesNotProvisioned('RabbitMqTransport', [
        `RabbitMQ ${missing.kind} ${missing.name}`
      ])
    }
    this.checkedResources.add(key)
  }

  /**
   * Checks exchanges and queues exist with passive declares, on channels of their own: the broker closes a channel
   * when what it checks for doesn't exist, so another is opened after each one that's missing
   * @returns those that don't exist
   * @throws RabbitMqResourceCheckRefused if the user has no permission to check one, which RabbitMQ 4.3.1 and later
   * require
   */
  private async findMissingResources(
    resources: RabbitMqResource[]
  ): Promise<RabbitMqResource[]> {
    const missing: RabbitMqResource[] = []
    let channel = await this.openCheckChannel()
    try {
      for (const resource of resources) {
        try {
          if (resource.kind === 'queue') {
            await channel.checkQueue(resource.name)
          } else {
            await channel.checkExchange(resource.name)
          }
        } catch (error) {
          if (isAccessRefused(error)) {
            throw new RabbitMqResourceCheckRefused(
              resource.kind,
              resource.name,
              error
            )
          }
          if (!isNotFound(error)) {
            throw error
          }
          missing.push(resource)
          channel = await this.openCheckChannel()
        }
      }
    } finally {
      this.abandonChannel(channel)
    }
    return missing
  }

  /**
   * Opens a channel for requests the broker may refuse by closing it, so the transport's own channel stays open
   */
  private async openCheckChannel(): Promise<Channel> {
    const channel = await this.connection!.createChannel()
    // The request that made the broker close the channel rejects with the same error
    channel.on('error', () => undefined)
    return channel
  }

  /**
   * Closes a channel without waiting, since amqplib never settles that if the connection is lost or blocked meanwhile
   */
  private abandonChannel(channel: Channel): void {
    channel.close().catch(() => undefined)
  }

  private async openConnection(): Promise<
    ChannelModel | RecoveringChannelModel
  > {
    const socketOptions = {
      clientProperties: { connection_name: this.configuration.queueName }
    }

    if (!this.connectionRecovery.enabled) {
      const connection = await connect(
        this.configuration.connectionString,
        socketOptions
      )
      connection.on('error', error =>
        this.logger.warn('RabbitMQ connection error', {
          error: serializeError(error)
        })
      )
      connection.on('close', error => {
        if (!this.isDisconnecting) {
          this.failRecovery(error)
        }
      })
      this.watchConnection(connection)
      return connection
    }

    const { initialDelay, maxDelay, factor, jitter, maxRetries } =
      this.connectionRecovery
    const connection = await connect(this.configuration.connectionString, {
      ...socketOptions,
      recovery: {
        initialDelay,
        maxDelay,
        factor,
        jitter,
        maxRetries,
        // Keep failing fast if the broker can't be reached on startup
        initialMaxRetries: 0,
        setup: assertConnectionOpen
      }
    })
    connection.on('error', error =>
      this.logger.warn('RabbitMQ connection error', {
        error: serializeError(error)
      })
    )
    connection.on('disconnect', error =>
      this.logger.warn('Lost connection to RabbitMQ, reconnecting', {
        error: serializeError(error)
      })
    )
    connection.on('reconnect-scheduled', ({ attempt, delay, error }) =>
      this.logger.debug('Reconnecting to RabbitMQ', {
        attempt,
        delay,
        error: serializeError(error)
      })
    )
    connection.on('connect', () => {
      this.logger.info('Reconnected to RabbitMQ')
      // What was being waited for may have been fixed with the connection
      this.connectionCount++
      this.recoveryDelays.forEach(endDelay => endDelay())
    })
    connection.on('reconnect-failed', error => this.failRecovery(error))
    this.watchConnection(connection)
    return connection
  }

  /**
   * Tells the publisher what happens to the connection it sends on
   */
  private watchConnection(
    connection: ChannelModel | RecoveringChannelModel
  ): void {
    const { publisher } = this
    connection.on('error', (error: Error & { code?: unknown }) => {
      // Only the broker's errors have a number. A reset socket's code is 'ECONNRESET'. amqplib emits no error for 320, an
      // operator or a stopping broker, which no message causes.
      if (typeof error.code === 'number') {
        publisher.connectionClosedByBroker(error as Error & { code: number })
      }
    })
    connection.on('blocked', (reason: string) => {
      this.logger.warn(
        'RabbitMQ stopped reading from the connection, so sends wait until it reads again',
        { reason }
      )
      publisher.setBlocked(true)
    })
    connection.on('unblocked', () => {
      this.logger.info('RabbitMQ is reading from the connection again')
      publisher.setBlocked(false)
    })
    // A connection that recovers emits 'disconnect' when it's lost, and one that doesn't emits 'close'
    connection.on('disconnect', () => publisher.connectionLost())
    connection.on('close', () => publisher.connectionLost())
  }

  /**
   * Opens a channel for the publisher, waiting for the connection to be back if it was lost, and declares the topology
   * on it when the bus provisioned at startup. Otherwise the broker could confirm a message, and then drop it because its
   * queue isn't bound again yet. If the broker refuses the topology, such as when the service queue was recreated with
   * other arguments, the channel is opened without it, for the messages that don't need it (see `topologyRefusalFor`).
   * @throws RabbitMqConnectionRecoveryFailed once it can't be opened
   */
  private async openPublishChannel(): Promise<ConfirmChannel> {
    const { enabled, maxRetries } = this.connectionRecovery
    let isTopologyRefused = false
    for (let attempt = 1; ; attempt++) {
      if (this.recoveryFailure) {
        throw this.recoveryFailure
      }
      try {
        const channel = await this.connection!.createConfirmChannel()
        // The publisher logs what it closes with. Without a listener, an error would crash the process.
        channel.on('error', () => undefined)
        channel.on('close', () => this.closedChannels.add(channel))
        try {
          // Fails if the channel closed before it could be listened for
          await channel.prefetch(0)
          if (!isTopologyRefused) {
            await this.restoreTopology(channel)
          }
          if (this.closedChannels.has(channel)) {
            // Its last reply and its close can arrive together
            throw new Error('The channel closed as it was opened')
          }
        } catch (error) {
          this.abandonChannel(channel)
          throw error
        }
        return channel
      } catch (error) {
        if (this.recoveryFailure) {
          throw this.recoveryFailure
        }
        if (
          this.topologyRefusal &&
          !this.isDisconnecting &&
          !isTopologyRefused &&
          isRefused(error)
        ) {
          isTopologyRefused = true
          continue
        }
        // Another connection may be to a broker that lost the topology and accepts it
        isTopologyRefused = false
        if (this.isDisconnecting || attempt > (enabled ? maxRetries : 0)) {
          throw new RabbitMqConnectionRecoveryFailed(error)
        }
        this.logger.warn(
          'Could not open a RabbitMQ channel to send messages on. Trying again',
          { attempt, error: serializeError(error) }
        )
        await this.waitBeforeRecovering(attempt)
      }
    }
  }

  /**
   * Opens the channel to consume on. It doesn't consume, or declare the topology, since the broker closes the channel if
   * it refuses either, such as while the service queue is missing (see `recoverConsumer`).
   * @returns the channel, or undefined if it closed while it was being set up
   */
  private async openChannel(): Promise<Channel | undefined> {
    const channel = await this.connection!.createChannel()
    // A channel without an error listener crashes the process when the broker closes it
    channel.on('error', error => {
      // On any other, the request that was refused rejects with it
      if (channel === this.channel || this.retiredChannels.has(channel)) {
        this.logger.warn('RabbitMQ channel error', {
          error: serializeError(error)
        })
      }
    })
    channel.on('close', () => this.channelClosed(channel))

    try {
      await channel.prefetch(this.concurrency)
    } catch (error) {
      if (!this.closedChannels.has(channel)) {
        await channel.close().catch(() => undefined)
      }
      throw error
    }

    return this.closedChannels.has(channel) ? undefined : channel
  }

  /**
   * Declares the topology again, when the bus provisioned at startup, in case the broker lost any of it. While the broker
   * refuses it, messages that need it aren't sent, and it's tried again in the background.
   */
  private async restoreTopology(channel: Channel): Promise<void> {
    this.assertedExchanges = {}
    this.assertedRetryQueues = new Set()
    if (!this.provisionedTopology) {
      return
    }
    try {
      await this.declareTopology(channel, this.provisionedTopology)
    } catch (error) {
      if (isRefused(error) && this.connectionRecovery.enabled) {
        this.topologyRefused(error)
      }
      throw error
    }
    if (this.topologyRefusal) {
      this.topologyRefusal = undefined
      if (this.loggedAt.delete(TOPOLOGY_REFUSED)) {
        this.logger.info('RabbitMQ topology restored', {
          queueName: this.configuration.queueName
        })
      }
      this.publisher.topologyChanged()
    }
  }

  private topologyRefused(error: Error & { code: number }): void {
    const { queueName } = this.configuration
    const wasTemporary = this.topologyRefusal?.isTemporary
    const isTemporary = !LASTING_REFUSALS.includes(error.code)
    this.topologyRefusal = { queueName, isTemporary, error }
    if (wasTemporary !== undefined && wasTemporary !== isTemporary) {
      this.loggedAt.delete(TOPOLOGY_REFUSED)
      this.publisher.topologyChanged()
    }
    this.logRepeatedError(
      TOPOLOGY_REFUSED,
      isTemporary
        ? "RabbitMQ can't declare what the service queue needs, such as because the node that has it is down. Messages this service handles wait to be sent until it can. Trying again"
        : 'RabbitMQ refused to declare what the service queue needs. Messages this service handles are rejected until that is fixed, as they could be lost. Trying again',
      {
        queueName,
        waiting: this.publisher.heldCount,
        error: serializeError(error)
      }
    )
    void this.recoverTopology()
  }

  /**
   * Declares the topology again until the broker accepts it, unless recovering the consumer does that already
   */
  private async recoverTopology(): Promise<void> {
    if (this.isRecoveringTopology) {
      return
    }
    this.isRecoveringTopology = true
    let attempt = 1
    while (
      this.topologyRefusal &&
      !this.isDisconnecting &&
      !this.recoveryFailure
    ) {
      attempt = await this.waitBeforeRecovering(attempt)
      if (
        this.topologyRefusal &&
        !this.isDisconnecting &&
        !this.consumerRecovery
      ) {
        // Logged when it's refused. Losing the channel is logged on its own.
        await this.restoreServiceQueue().catch(() => undefined)
      }
    }
    this.isRecoveringTopology = false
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
    const refusal = this.topologyRefusal
    if (!refusal || isLastResort) {
      return undefined
    }
    const isAffected = isCopy
      ? this.isQueueInDoubt() && routingKey !== this.deadLetterQueue
      : exchange === DEFAULT_EXCHANGE
        ? refusal.isTemporary && routingKey === refusal.queueName
        : this.provisionedTopology?.handledExchanges.includes(exchange)
    if (!isAffected) {
      return undefined
    }
    if (!isCopy && !refusal.isTemporary) {
      return refusal
    }
    return this.isStopOverdue
      ? { ...refusal, isTemporary: false, hasStopped: true }
      : { ...refusal, isTemporary: true }
  }

  private channelClosed(channel: Channel): void {
    this.closedChannels.add(channel)
    if (this.consumer?.channel === channel) {
      this.consumer = undefined
    }
    this.retiredChannels.delete(channel)
    if (this.isDisconnecting) {
      return
    }
    // Messages received on the closed channel can't be acked. The broker redelivers them.
    this.consumptionQueue = this.consumptionQueue.filter(
      message => this.messageChannels.get(message) !== channel
    )
    // So a copy that's held for one of them is given up
    this.publisher.topologyChanged()
    if (channel !== this.channel) {
      return
    }

    this.channel = undefined

    if (!this.connectionRecovery.enabled) {
      this.failRecovery(undefined)
      return
    }

    this.logger.warn('RabbitMQ channel closed, reopening')
    void this.recoverChannel()
  }

  private async recoverChannel(): Promise<void> {
    if (this.isRecoveringChannel) {
      return
    }
    this.isRecoveringChannel = true

    try {
      for (
        let attempt = 1;
        !this.channel && !this.isDisconnecting && !this.recoveryFailure;
        attempt++
      ) {
        try {
          const channel = await this.openChannel()
          if (channel && (this.isDisconnecting || this.channel)) {
            // The recovery of the consumer may have replaced the lost channel meanwhile
            await channel.close().catch(() => undefined)
            return
          }
          if (channel) {
            this.channel = channel
            this.logger.info('RabbitMQ channel reopened')
            this.channelEvents.emit(ChannelEvent.Opened, channel)
            if (this.isStarted && !this.consumerRecovery) {
              // One in progress carries on instead, so a consumer that closes its channel each time still backs off
              void this.recoverConsumer()
            }
            return
          }
        } catch (error) {
          if (!this.channel && attempt > this.connectionRecovery.maxRetries) {
            this.failRecovery(error)
            return
          }
          this.logger.debug('Failed to reopen RabbitMQ channel', {
            attempt,
            error: serializeError(error)
          })
        }

        await this.waitBeforeRecovering(attempt)
      }
    } finally {
      this.isRecoveringChannel = false
    }
  }

  /**
   * Called when the broker cancels the consumer, such as when the service queue is deleted or moves to another node.
   * The channel stays open, so messages already received are still handled and settled on it. Closing it would skip
   * the retry or dead letter copy of a message being handled, which a deleted queue can't redeliver.
   */
  private consumerCancelled(): void {
    const { queueName } = this.configuration
    this.consumer = undefined
    if (!this.connectionRecovery.enabled) {
      this.logger.error(
        'RabbitMQ cancelled the consumer, and connection recovery is disabled. No more messages will be received until the bus is restarted',
        { queueName }
      )
      return
    }
    this.logger.warn('RabbitMQ cancelled the consumer, consuming again', {
      queueName
    })
    if (this.provisionedTopology && !this.topologyRefusal) {
      // The queue was probably deleted. Until it's declared again, RabbitMQ would confirm messages for it and drop them.
      this.topologyRefusal = { queueName, isTemporary: true }
      void this.recoverTopology()
    }
    void this.recoverConsumer()
  }

  /**
   * Consumes again, backing off until the service queue exists and the broker accepts the consumer. If the channel is lost
   * meanwhile, it carries on once it's reopened. It isn't limited by `maxRetries`: sends still work, so nothing
   * would show that the transport had stopped receiving for good. It ends when the transport stops, or gives up on the
   * connection.
   */
  private async recoverConsumer(): Promise<void> {
    const { queueName } = this.configuration
    const recovery = Symbol('consumer recovery')
    this.consumerRecovery = recovery
    const isNeeded = () =>
      this.consumerRecovery === recovery &&
      this.isStarted &&
      !this.isDisconnecting &&
      !this.recoveryFailure &&
      !this.consumer

    let attempt = 1
    while (isNeeded()) {
      try {
        await this.restoreServiceQueue()
        // Only now, since the channel may have been lost and reopened meanwhile
        await this.getChannel()
        if (await this.consumeOnNewChannel(isNeeded)) {
          this.loggedAt.delete(NOT_RECEIVING)
          this.logger.info('RabbitMQ consumer restored', { queueName })
        }
      } catch (error) {
        if (isNeeded()) {
          this.logNotReceiving(attempt, error)
        }
      }
      if (isNeeded()) {
        attempt = await this.waitBeforeRecovering(attempt)
      }
    }

    if (this.consumerRecovery === recovery) {
      this.consumerRecovery = undefined
    }
  }

  /**
   * Consumes on a new channel, and uses it instead of the current one if the broker accepts the consumer. If it doesn't,
   * it closes the channel, and that mustn't be one that messages being handled still have to be settled on.
   * @param isNeeded whether to consume once the channel is open
   * @returns whether it's consuming
   */
  private async consumeOnNewChannel(isNeeded: () => boolean): Promise<boolean> {
    const channel = await this.openChannel()
    if (!channel) {
      return false
    }
    if (!isNeeded()) {
      this.abandonChannel(channel)
      return false
    }
    await this.consume(channel)
    if (this.consumer?.channel !== channel) {
      // Stopped, cancelled or lost meanwhile
      this.retireChannel(channel)
      return false
    }
    const previous = this.channel
    this.channel = channel
    if (previous) {
      this.retireChannel(previous)
    } else {
      this.channelEvents.emit(ChannelEvent.Opened, channel)
    }
    return true
  }

  /**
   * Closes a channel that's no longer consumed on, once the messages received on it are settled
   */
  private retireChannel(channel: Channel): void {
    if (this.closedChannels.has(channel)) {
      return
    }
    this.retiredChannels.add(channel)
    this.closeIfSettled(channel)
  }

  private closeIfSettled(channel: Channel): void {
    if (
      this.retiredChannels.has(channel) &&
      !this.unsettledCounts.get(channel)
    ) {
      this.retiredChannels.delete(channel)
      this.abandonChannel(channel)
    }
  }

  /**
   * Counts a message that was acked or returned on the channel it was received on
   */
  private countSettled(channel: Channel | undefined): void {
    if (channel) {
      const count = this.unsettledCounts.get(channel) ?? 0
      this.unsettledCounts.set(channel, Math.max(0, count - 1))
      this.closeIfSettled(channel)
    }
  }

  /**
   * Checks the service queue exists, or declares it with the rest of the topology when the bus provisioned at startup,
   * on a channel of its own
   * @throws ResourcesNotProvisioned if the bus didn't provision at startup and the queue doesn't exist
   */
  private async restoreServiceQueue(): Promise<void> {
    if (this.provisionedTopology) {
      const channel = await this.openCheckChannel()
      try {
        await this.restoreTopology(channel)
      } finally {
        this.abandonChannel(channel)
      }
      return
    }
    if (!(await this.serviceQueueExists())) {
      throw new ResourcesNotProvisioned('RabbitMqTransport', [
        `RabbitMQ queue ${this.configuration.queueName}`
      ])
    }
  }

  /**
   * Checks the service queue exists. Consuming from a missing queue would make the broker close the transport's channel,
   * so it's checked on another first, even when resources aren't verified. It needs no more permission than consuming
   * does.
   */
  private async serviceQueueExists(): Promise<boolean> {
    const missing = await this.findMissingResources([
      { kind: 'queue', name: this.configuration.queueName }
    ])
    return missing.length === 0
  }

  private logNotReceiving(attempt: number, error: unknown): void {
    if (isChannelLost(error)) {
      // Losing the channel is logged on its own, and says nothing about the queue
      this.logger.debug('Channel was lost while consuming again', {
        attempt,
        error: serializeError(error)
      })
      return
    }
    this.logRepeatedError(
      NOT_RECEIVING,
      'Could not consume from the RabbitMQ queue, so no messages are being received. Trying again',
      {
        queueName: this.configuration.queueName,
        attempt,
        error: serializeError(error)
      }
    )
  }

  /**
   * Logs an error the first time, then once a minute at most while it repeats. The others are logged for debugging.
   * @param key what's failing. It's logged straight away again once it's deleted from `loggedAt`.
   */
  private logRepeatedError(
    key: string,
    message: string,
    context: object
  ): void {
    const now = Date.now()
    const loggedAt = this.loggedAt.get(key)
    if (loggedAt !== undefined && now - loggedAt < REPEATED_ERROR_INTERVAL_MS) {
      this.logger.debug(message, context)
      return
    }
    this.loggedAt.set(key, now)
    this.logger.error(message, context)
  }

  /**
   * Waits after a failed recovery attempt, for longer after each one, or until the connection is back if it's lost
   * @returns the number of the next attempt, which starts again if the connection was made again meanwhile
   */
  private async waitBeforeRecovering(attempt: number): Promise<number> {
    const { initialDelay, factor, maxDelay } = this.connectionRecovery
    const { connectionCount } = this
    await this.waitFor(
      Math.min(maxDelay, initialDelay * factor ** (attempt - 1))
    )
    return connectionCount === this.connectionCount ? attempt + 1 : 1
  }

  /**
   * Waits, unless the transport disconnects or gives up on the connection first
   * @param signal ends the wait too
   */
  private async waitFor(
    delay: Milliseconds,
    signal?: AbortSignal
  ): Promise<void> {
    if (signal?.aborted) {
      return
    }
    await new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timeout)
        this.recoveryDelays.delete(done)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      const timeout = setTimeout(done, delay)
      this.recoveryDelays.add(done)
      signal?.addEventListener('abort', done)
    })
  }

  private failRecovery(error: unknown): void {
    if (this.recoveryFailure) {
      return
    }
    this.recoveryFailure = new RabbitMqConnectionRecoveryFailed(error)
    this.logger.error(
      'Unable to recover the connection to RabbitMQ. No more messages will be sent or received',
      { error: serializeError(error) }
    )
    this.channelEvents.emit(ChannelEvent.RecoveryFailed)
    this.recoveryDelays.forEach(endDelay => endDelay())
  }

  /**
   * Gets the open channel, waiting for it to be reopened if it was lost.
   * @throws {RabbitMqConnectionRecoveryFailed} if the channel can't be reopened
   */
  private async getChannel(): Promise<Channel> {
    if (this.channel) {
      return this.channel
    }
    if (this.recoveryFailure) {
      throw this.recoveryFailure
    }

    return new Promise<Channel>((resolve, reject) => {
      const onOpened = (channel: Channel) => {
        unsubscribe()
        resolve(channel)
      }
      const onRecoveryFailed = () => {
        unsubscribe()
        reject(this.recoveryFailure)
      }
      const unsubscribe = () => {
        this.channelEvents.off(ChannelEvent.Opened, onOpened)
        this.channelEvents.off(ChannelEvent.RecoveryFailed, onRecoveryFailed)
      }
      this.channelEvents.on(ChannelEvent.Opened, onOpened)
      this.channelEvents.on(ChannelEvent.RecoveryFailed, onRecoveryFailed)
    })
  }

  private isChannelOpen(channel: Channel): boolean {
    return !this.closedChannels.has(channel)
  }

  /**
   * Acks, nacks or dead-letters a message on the channel it was received on. If that channel has
   * closed, the delivery can't be settled and the broker redelivers the message, so this is skipped.
   */
  private settleMessage(
    message: RabbitMqMessage,
    action: string,
    settle: (channel: Channel) => void
  ): void {
    const channel = this.messageChannels.get(message) ?? this.channel
    const logStaleMessage = () =>
      this.logger.warn(
        `Message can't be ${action} because the channel it was received on has closed. The broker will redeliver it`,
        { messageId: message.properties.messageId }
      )

    if (!channel || !this.isChannelOpen(channel)) {
      logStaleMessage()
      return
    }

    try {
      settle(channel)
      this.countSettled(channel)
    } catch (error) {
      if (!(error instanceof IllegalOperationError)) {
        throw error
      }
      // The channel is closing but hasn't emitted 'close' yet
      logStaleMessage()
    }
  }

  /**
   * Consumes from the service queue, unless the transport is stopped, the channel has closed or it's already consuming
   */
  private async consume(channel: Channel): Promise<void> {
    if (!this.isStarted || this.closedChannels.has(channel) || this.consumer) {
      return
    }
    // The tag is chosen here rather than by the broker, so stop() can cancel a consumer that's still being made
    const consumer = { channel, tag: randomUUID() }
    this.consumer = consumer
    try {
      await channel.consume(
        this.configuration.queueName,
        (msg: ConsumeMessage | null) => {
          if (!msg) {
            // stop() may have cancelled it already
            if (this.consumer === consumer) {
              this.consumerCancelled()
            } else {
              this.wasConsuming = false
            }
            return
          }
          this.messageChannels.set(msg, channel)
          this.unsettledCounts.set(
            channel,
            (this.unsettledCounts.get(channel) ?? 0) + 1
          )
          this.consumptionQueue.push(msg)
          this.consumptionQueueEvents.emit(ConsumptionQueueEvent.Pushed)
        },
        { noAck: false, consumerTag: consumer.tag }
      )
    } catch (error) {
      if (this.consumer === consumer) {
        this.consumer = undefined
      }
      throw error
    }
  }

  private async assertExchange(
    channel: Channel,
    topicIdentifier: string
  ): Promise<void> {
    if (!this.assertedExchanges[topicIdentifier]) {
      this.logger.debug('Asserting exchange', { messageName: topicIdentifier })
      await channel.assertExchange(topicIdentifier, 'fanout', {
        durable: true
      })
      this.assertedExchanges[topicIdentifier] = true
    }
  }

  /**
   * Declares the exchange of a message the first time it's published to, when the bus provisioned at startup, or
   * otherwise checks once that it exists, since the broker closes the channel of a publish to an exchange that
   * doesn't. Sends to the same exchange share one check, since a connection has a limited number of channels.
   * @param again whether to do it even if it was done before
   * @returns undefined when there's nothing to wait for
   * @throws ResourcesNotProvisioned if the bus didn't provision at startup and the exchange doesn't exist
   */
  private ensureExchange(
    exchange: string,
    again: boolean
  ): Promise<void> | undefined {
    if (again) {
      delete this.assertedExchanges[exchange]
      this.checkedResources.delete(`exchange:${exchange}`)
    }
    if (
      this.topologyRefusal &&
      this.provisionedTopology?.handledExchanges.includes(exchange)
    ) {
      // It's declared with the topology, which the send waits for or is rejected by
      return undefined
    }
    const isKnown = this.provisionedTopology
      ? this.assertedExchanges[exchange]
      : !this.verifyResources ||
        this.checkedResources.has(`exchange:${exchange}`)
    if (isKnown) {
      return undefined
    }
    let check = this.exchangeChecks.get(exchange)
    if (!check) {
      check = this.checkExchange(exchange).finally(() =>
        this.exchangeChecks.delete(exchange)
      )
      this.exchangeChecks.set(exchange, check)
    }
    return check
  }

  /**
   * Declares or checks an exchange on a channel of its own, and tries again if the channel is lost before the broker
   * answers
   */
  private async checkExchange(exchange: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        if (this.provisionedTopology) {
          await this.declareOrCheck(
            { kind: 'exchange', name: exchange },
            channel => this.assertExchange(channel, exchange)
          )
          this.assertedExchanges[exchange] = true
        } else {
          await this.ensureExists({ kind: 'exchange', name: exchange })
        }
        return
      } catch (error) {
        if (this.recoveryFailure) {
          throw this.recoveryFailure
        }
        if (this.isDisconnecting || !isChannelLost(error)) {
          throw error
        }
        this.logger.debug('Channel was lost while checking an exchange', {
          exchange,
          attempt
        })
      }
      await this.waitBeforeRecovering(attempt)
    }
  }

  /**
   * Works out the exchanges and queues the bus needs
   */
  private planTopology({
    handlerRegistry,
    sendOnly,
    messageNames,
    sendsAnyMessage = false
  }: Pick<
    TransportProvisionOptions,
    'handlerRegistry' | 'sendOnly' | 'messageNames'
  > &
    Partial<
      Pick<TransportProvisionOptions, 'sendsAnyMessage'>
    >): RabbitMqTopology {
    if (sendOnly) {
      return {
        messageExchanges: [...new Set(messageNames)],
        handledExchanges: [],
        sendOnly,
        sendsAnyMessage
      }
    }
    const handledExchanges = [
      ...new Set([
        ...handlerRegistry.getMessageNames(),
        ...handlerRegistry.getExternallyManagedTopicIdentifiers()
      ])
    ]
    return {
      messageExchanges: [...new Set([...messageNames, ...handledExchanges])],
      handledExchanges,
      sendOnly,
      sendsAnyMessage
    }
  }

  /**
   * The name of each retry queue a message can wait in
   */
  private retryQueues(): string[] {
    return RETRY_QUEUE_DELAYS.map(delay => `${this.retryQueue}-${delay}ms`)
  }

  /**
   * A retry queue, which holds returned messages until their per-message TTL expires, then dead-letters them to the
   * service queue's exchange with an empty routing key, which routes them to the back of the service queue
   */
  private retryQueueDefinition(name: string): RabbitMqQueue {
    return {
      name,
      durable: true,
      arguments: {
        'x-dead-letter-exchange': this.serviceQueueExchange,
        'x-dead-letter-routing-key': ''
      }
    }
  }

  /**
   * Every queue the transport declares for a bus that receives, with the arguments it's declared with
   */
  private queueDefinitions(): RabbitMqQueue[] {
    return [
      {
        name: this.configuration.queueName,
        durable: true,
        arguments: {
          'x-dead-letter-exchange': this.retryQueueExchange,
          'x-dead-letter-routing-key': 'retry'
        }
      },
      /*
       Returned messages are delayed in per-delay retry queues (see returnMessage). This retry queue,
       with its 1 ms TTL, is what earlier versions nacked messages into. It's kept so messages already
       in it drain back to the service queue, and because the service queue's dead-letter arguments
       point at it: changing them would make declaring an existing service queue fail.
      */
      {
        name: this.retryQueue,
        durable: true,
        arguments: {
          'x-message-ttl': 1,
          'x-dead-letter-exchange': this.serviceQueueExchange,
          'x-dead-letter-routing-key': ''
        }
      },
      { name: this.deadLetterQueue, durable: true, arguments: {} },
      ...this.retryQueues().map(name => this.retryQueueDefinition(name))
    ]
  }

  /**
   * Declares a queue with exactly the durability and arguments of its definition
   */
  private async assertQueue(
    channel: Channel,
    { name, durable, arguments: queueArguments }: RabbitMqQueue
  ): Promise<void> {
    await channel.assertQueue(name, {
      durable,
      arguments: { ...queueArguments }
    })
  }

  /**
   * The exchanges and queues `initialize()` checks exist: those the bus receives through. The exchanges of messages
   * it only sends are checked the first time it sends to each.
   */
  private listResources(topology: RabbitMqTopology): RabbitMqResource[] {
    if (topology.sendOnly) {
      return []
    }
    const exchanges = [
      this.retryQueueExchange,
      this.serviceQueueExchange,
      ...topology.handledExchanges
    ]
    return [
      ...exchanges.map(name => ({ kind: 'exchange' as const, name })),
      ...this.queueDefinitions().map(({ name }) => ({
        kind: 'queue' as const,
        name
      }))
    ]
  }

  /**
   * Describes the exchanges, queues and bindings of the topology for a provisioning plan, with every setting they
   * need, so they can be declared from it by other tooling
   */
  private describeTopology(topology: RabbitMqTopology): ProvisionedResource[] {
    const exchanges: ProvisionedResource[] = topology.messageExchanges.map(
      name => ({
        type: 'rabbitmq-exchange',
        name,
        properties: { type: 'fanout', durable: true }
      })
    )
    if (topology.sendOnly) {
      return exchanges
    }
    const queueName = this.configuration.queueName
    const binding = (
      queue: string,
      exchange: string,
      routingKey: string
    ): ProvisionedResource => ({
      type: 'rabbitmq-binding',
      name: `${exchange} -> ${queue}`,
      properties: { exchange, queue, routingKey }
    })
    return [
      ...[this.retryQueueExchange, this.serviceQueueExchange].map(name => ({
        type: 'rabbitmq-exchange',
        name,
        properties: { type: 'direct', durable: true }
      })),
      ...exchanges,
      ...this.queueDefinitions().map(
        ({
          name,
          durable,
          arguments: queueArguments
        }): ProvisionedResource => ({
          type: 'rabbitmq-queue',
          name,
          properties: { durable, arguments: { ...queueArguments } }
        })
      ),
      binding(this.retryQueue, this.retryQueueExchange, 'retry'),
      binding(this.deadLetterQueue, this.retryQueueExchange, 'error'),
      binding(queueName, this.serviceQueueExchange, ''),
      ...topology.handledExchanges.map(exchange =>
        binding(queueName, exchange, '')
      )
    ]
  }

  /**
   * The vhost permissions the transport needs at runtime once the topology is declared. It declares nothing, so it
   * needs no `configure` permission. It publishes to the exchange of each message, or any exchange when it may send
   * any message, and to the default exchange (for retries, dead letters and replies), and consumes the service
   * queue. From RabbitMQ 4.3.1, the passive declares that check exchanges and queues exist need some permission on
   * each, so `read` also covers the dead letter and retry queues, and the service and legacy retry exchanges, which
   * share the queues' names.
   */
  private runtimePermissions(topology: RabbitMqTopology): {
    configure: string
    write: string
    read: string
  } {
    return {
      configure: '^$',
      write: topology.sendsAnyMessage
        ? '.*'
        : matchExactly(['amq.default', ...topology.messageExchanges]),
      read: topology.sendOnly
        ? '^$'
        : `^(${[
            this.configuration.queueName,
            this.retryQueue,
            this.deadLetterQueue
          ]
            .map(escapeRegExp)
            .join('|')}|${escapeRegExp(this.retryQueue)}-\\d+ms)$`
    }
  }

  /**
   * Declares the exchanges, queues and bindings of the topology
   */
  private async declareTopology(
    channel: Channel,
    topology: RabbitMqTopology
  ): Promise<void> {
    if (!topology.sendOnly) {
      await this.createExchanges(channel)
      await this.createQueues(channel)
      await this.bindQueues(channel)
      for (const retryQueue of this.retryQueues()) {
        await this.assertRetryQueue(channel, retryQueue)
      }
    }
    await Promise.all(
      topology.messageExchanges.map(async exchange =>
        this.assertExchange(channel, exchange)
      )
    )
    await Promise.all(
      topology.handledExchanges.map(async exchangeName => {
        this.logger.debug('Binding exchange to queue.', {
          exchangeName,
          queueName: this.configuration.queueName
        })
        await channel.bindQueue(this.configuration.queueName, exchangeName, '')
      })
    )
  }

  private async createExchanges(channel: Channel): Promise<void> {
    await channel.assertExchange(this.retryQueueExchange, 'direct', {
      durable: true
    })

    await channel.assertExchange(this.serviceQueueExchange, 'direct', {
      durable: true
    })
  }

  private async bindQueues(channel: Channel): Promise<void> {
    await channel.bindQueue(this.retryQueue, this.retryQueueExchange, 'retry')

    await channel.bindQueue(
      this.deadLetterQueue,
      this.retryQueueExchange,
      'error'
    )

    await channel.bindQueue(
      this.configuration.queueName,
      this.serviceQueueExchange,
      ''
    )
  }

  private async createQueues(channel: Channel): Promise<void> {
    for (const queue of this.queueDefinitions()) {
      if (!this.retryQueues().includes(queue.name)) {
        await this.assertQueue(channel, queue)
      }
    }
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
          : again => this.ensureExchange(exchange, again)
      },
      sendOptions.timeoutMs
    )
  }
}
