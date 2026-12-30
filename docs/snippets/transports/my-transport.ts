import {
  closeOrDestroy,
  ConnectionHealth,
  CoreDependencies,
  createMessageFailure,
  DEFAULT_DEAD_LETTER_QUEUE_NAME,
  DisposeOptions,
  EndpointNotFound,
  FAILURE_HEADER,
  Logger,
  MessageFailure,
  MessageNotSendable,
  Milliseconds,
  ProvisioningPlan,
  ResourcesNotProvisioned,
  toFailureHeader,
  Transport,
  TransportConfiguration,
  TransportHeaderReserved,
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
import {
  BrokerClient,
  BrokerMessage,
  QueueNotFoundError
} from './broker-client.js'

// The largest header the broker accepts
const MAX_HEADER_BYTES = 32_768

// The headers the transport writes itself, which middleware can't set
const RESERVED_HEADERS = [
  'correlationId',
  'messageId',
  'sentAt',
  'replyTo',
  'attributes',
  'stickyAttributes',
  FAILURE_HEADER
]

export interface MyTransportConfiguration extends TransportConfiguration {
  connectionString: string
}

export class MyTransport implements Transport<BrokerMessage> {
  // Each message goes through a topic of its own, which provision() creates
  readonly hasMessageTopics = true

  private coreDependencies!: CoreDependencies
  private logger!: Logger
  private reportUnreadableMessage: TransportInitializationOptions['reportUnreadableMessage']
  private startedAt: Date | undefined
  private answeredAt: Date | undefined

  constructor(
    private readonly configuration: MyTransportConfiguration,
    private readonly client: BrokerClient
  ) {}

  // Identifies the service, so it's the name of the queue it receives from
  get endpointName(): string {
    return this.configuration.queueName
  }

  // Called by Bus.configure().build() with the bus' serializer and logger
  prepare(coreDependencies: CoreDependencies): void {
    this.coreDependencies = coreDependencies
    this.logger = coreDependencies.loggerFactory('my-org:my-transport')
  }

  async connect(): Promise<void> {
    await this.client.connect()
  }

  // What bus.health() goes by. It only says what the client already knows.
  connectionHealth(): ConnectionHealth {
    const { startedAt, answeredAt } = this
    const { lostAt } = this.client
    if (lostAt) {
      return {
        status: 'down',
        since: lostAt,
        answeredAt,
        reason: 'Lost the connection to the broker'
      }
    }
    // Until the first answer, the bus isn't ready
    return startedAt && !answeredAt
      ? { status: 'down', since: startedAt, reason: 'No answer yet' }
      : { status: 'up', answeredAt }
  }

  async start(): Promise<void> {
    this.startedAt = new Date()
    this.answeredAt = undefined
  }

  // Close what connect() opened, or destroy it once the bus' time to close is up
  async dispose({ signal }: DisposeOptions): Promise<void> {
    await closeOrDestroy(
      async () => this.client.close(),
      () => this.client.destroy(),
      signal
    )
  }

  // Create a topic for every message the bus handles or sends, and the service queue, subscribed to those it handles.
  // Run at deploy time by `bus provision`, or at startup with withAutoProvision(). It must be safe to run again.
  async provision({
    handledMessageNames,
    topicIdentifiers,
    messageNames,
    sendOnly,
    dryRun
  }: TransportProvisionOptions): Promise<ProvisioningPlan> {
    const { queueName } = this.configuration
    const queues = sendOnly ? [] : [queueName, this.deadLetterQueueName]
    const subscribedTopics = sendOnly
      ? []
      : [
          ...handledMessageNames,
          // Topics of the messages handled by withCustomHandler, which others create
          ...topicIdentifiers
        ]
    const plan: ProvisioningPlan = {
      adapter: 'MyTransport',
      resources: [
        ...queues.map(name => ({ type: 'queue', name })),
        ...messageNames.map(name => ({ type: 'topic', name })),
        ...subscribedTopics.map(topic => ({
          type: 'subscription',
          name: `${topic} -> ${queueName}`
        }))
      ]
    }
    if (dryRun) {
      return plan
    }
    for (const queue of queues) {
      await this.client.createQueue(queue)
    }
    for (const topic of messageNames) {
      await this.client.createTopic(topic)
    }
    for (const topic of subscribedTopics) {
      await this.client.subscribe(queueName, topic)
    }
    return plan
  }

  // Create nothing at startup: only check that what provision() creates exists
  async initialize({
    handledMessageNames,
    topicIdentifiers,
    sendOnly,
    verifyResources,
    reportUnreadableMessage
  }: TransportInitializationOptions): Promise<void> {
    this.reportUnreadableMessage = reportUnreadableMessage
    if (sendOnly || !verifyResources) {
      return
    }
    const { queueName } = this.configuration
    const missing: string[] = []
    for (const queue of [queueName, this.deadLetterQueueName]) {
      if (!(await this.client.queueExists(queue))) {
        missing.push(`queue ${queue}`)
      }
    }
    for (const topic of [...handledMessageNames, ...topicIdentifiers]) {
      if (!(await this.client.isSubscribed(queueName, topic))) {
        missing.push(`subscription ${topic} -> ${queueName}`)
      }
    }
    if (missing.length) {
      throw new ResourcesNotProvisioned('MyTransport', missing)
    }
  }

  // Called by the bus before it buffers, stores or sends a message, so a message that can't be sent is refused first
  assertSendable({
    message,
    attributes,
    headers
  }: TransportOutgoingMessage): void {
    this.toHeaders(message.$name, attributes, { headers })
  }

  async publish<TEvent extends Event>(
    event: TEvent,
    attributes?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void> {
    await this.dispatch(event, attributes, sendOptions)
  }

  async send<TCommand extends Command>(
    command: TCommand,
    attributes?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void> {
    await this.dispatch(command, attributes, sendOptions)
  }

  // Sends a reply straight to the requester's queue, bypassing the topics, so no
  // other service receives it
  async sendToAddress(
    address: string,
    message: Message,
    attributes?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void> {
    try {
      await this.client.sendToQueue(
        address,
        this.coreDependencies.messageSerializer.serialize(message),
        this.toHeaders(message.$name, attributes, sendOptions)
      )
    } catch (error) {
      // Retrying can't help, so the bus dead-letters the request
      throw error instanceof QueueNotFoundError
        ? new EndpointNotFound('MyTransport', error)
        : error
    }
  }

  async readNextMessage(): Promise<
    TransportMessage<BrokerMessage> | undefined
  > {
    const raw = await this.client.receive(this.configuration.queueName)
    this.answeredAt = new Date()
    if (!raw) {
      return undefined
    }
    try {
      return this.toTransportMessage(raw)
    } catch (error) {
      // It can't be read however often it's delivered, so it would come back forever
      const failure = createMessageFailure(error, {
        failedAttempts: raw.deliveryCount,
        endpoint: this.endpointName,
        messageId: raw.headers.messageId
      })
      const deadLettered = this.deadLetter(raw, failure)
      // The bus doesn't see this message, so tell it for withWideEvents()
      this.reportUnreadableMessage?.(failure, deadLettered)
      await deadLettered
      return undefined
    }
  }

  private toTransportMessage(
    raw: BrokerMessage
  ): TransportMessage<BrokerMessage> {
    return {
      id: raw.id,
      raw,
      // Restores the message's Dates and classes from the bus' message types
      domainMessage: this.coreDependencies.messageSerializer.deserialize(
        raw.body
      ),
      attributes: {
        correlationId: raw.headers.correlationId,
        messageId: raw.headers.messageId,
        sentAt: raw.headers.sentAt,
        // The return address that ctx.reply() sends replies to
        replyTo: raw.headers.replyTo,
        attributes: JSON.parse(raw.headers.attributes ?? '{}'),
        stickyAttributes: JSON.parse(raw.headers.stickyAttributes ?? '{}')
      },
      // Every delivery before this one failed, or the message would have been acked
      failedAttempts: raw.deliveryCount - 1
    }
  }

  async deleteMessage(message: TransportMessage<BrokerMessage>): Promise<void> {
    await this.client.ack(this.configuration.queueName, message.raw.id)
  }

  // The bus' recoverability policy chose the delay, and decides when the message is out of attempts
  async returnMessage(
    { raw }: TransportMessage<BrokerMessage>,
    delay: Milliseconds
  ): Promise<void> {
    await this.client.retry(this.configuration.queueName, raw.id, delay)
  }

  // Moves the message to the dead letter queue, with why it failed in a bus-failure header
  async fail(
    { raw }: TransportMessage<BrokerMessage>,
    failure: MessageFailure
  ): Promise<void> {
    await this.deadLetter(raw, failure)
  }

  private async deadLetter(
    raw: BrokerMessage,
    failure: MessageFailure
  ): Promise<void> {
    this.logger.debug('Dead-lettering message', { messageId: raw.id })
    await this.client.moveTo(this.deadLetterQueueName, {
      ...raw,
      headers: { ...raw.headers, [FAILURE_HEADER]: toFailureHeader(failure) }
    })
    await this.client.ack(this.configuration.queueName, raw.id)
  }

  private get deadLetterQueueName(): string {
    return (
      this.configuration.deadLetterQueueName ?? DEFAULT_DEAD_LETTER_QUEUE_NAME
    )
  }

  private async dispatch(
    message: Command | Event,
    attributes?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void> {
    await this.client.publish(
      message.$name,
      this.coreDependencies.messageSerializer.serialize(message),
      this.toHeaders(message.$name, attributes, sendOptions)
    )
  }

  // Shared by assertSendable() and the sends, so both check what's really sent
  private toHeaders(
    messageName: string,
    attributes: MessageAttributes = { attributes: {}, stickyAttributes: {} },
    { headers = {} }: TransportSendOptions = {}
  ): Record<string, string> {
    const reserved = Object.keys(headers).find(name =>
      RESERVED_HEADERS.includes(name)
    )
    if (reserved) {
      throw new TransportHeaderReserved(reserved, 'MyTransport')
    }
    const written = {
      // Native headers set by outgoing middleware
      ...Object.fromEntries(
        Object.entries(headers).map(([name, value]) => [name, String(value)])
      ),
      ...(attributes.correlationId && {
        correlationId: attributes.correlationId
      }),
      // The bus sets both on every message it sends
      ...(attributes.messageId && { messageId: attributes.messageId }),
      ...(attributes.sentAt && { sentAt: attributes.sentAt }),
      // Set on every message from a bus that receives messages
      ...(attributes.replyTo && { replyTo: attributes.replyTo }),
      attributes: JSON.stringify(attributes.attributes),
      stickyAttributes: JSON.stringify(attributes.stickyAttributes)
    }
    // The broker refuses these however often they're sent. Name what's at fault, never its value
    for (const [name, value] of Object.entries(written)) {
      const size = Buffer.byteLength(value)
      if (size > MAX_HEADER_BYTES) {
        throw new MessageNotSendable(
          messageName,
          'MyTransport',
          `its ${JSON.stringify(name.slice(0, 100))} header is ${size} bytes, and the most is ${MAX_HEADER_BYTES}`
        )
      }
    }
    return written
  }
}
