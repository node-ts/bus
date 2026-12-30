import { ServiceBusClient, ServiceBusReceivedMessage } from '@azure/service-bus'
import {
  Bus,
  BusInstance,
  deadLetter,
  defaultRecoverability,
  EndpointNotFound,
  FAILURE_HEADER,
  fromFailureHeader,
  handlerFor,
  InMemoryPersistence,
  Logger,
  MessageFailure,
  MessageNotSendable,
  ProvisioningPlan,
  ResourcesNotProvisioned,
  retry,
  TransportHeaderReserved,
  TransportSendOptions
} from '@node-ts/bus-core'
import { Message, MessageAttributes } from '@node-ts/bus-messages'
import {
  messageTypes as busTestMessageTypes,
  DeadLetteredMessage,
  TestEvent,
  TestReply,
  TestReplyRequest,
  TestSystemMessage,
  transportTests
} from '@node-ts/bus-test'
import { EventEmitter, once } from 'node:events'
import { setTimeout as elapse } from 'node:timers/promises'
import { It, Mock, Times } from 'typemoq'
import { AzureServiceBusTransport } from './azure-service-bus-transport'
import { resolveTopicName } from './entity-names'
import {
  AzureServiceBusMessageTooLarge,
  AzureServiceBusOperationTimedOut,
  AzureServiceBusTransportDisposed
} from './error'
import { toMessageAttributes } from './message-properties'
import {
  amqpBinaryId,
  amqpValue,
  createEmulatorAdministrationClient,
  createEmulatorClient,
  createProxiedEmulatorClient,
  deleteAllEntities,
  messageTypes,
  startEmulatorProxy,
  TcpProxy,
  TestCommand
} from './test'

jest.setTimeout(60_000)

const resourcePrefix = 'bus-asb'
const systemMessageTopic = `${resourcePrefix}-test-system-message`

/**
 * Reads the messages on a queue, waiting up to 5 seconds by default for the first, then completes them
 */
const receiveAll = async (
  client: ServiceBusClient,
  queueName: string,
  maxWaitTimeInMs = 5_000
): Promise<ServiceBusReceivedMessage[]> => {
  const receiver = client.createReceiver(queueName, {
    skipParsingBodyAsJson: true
  })
  try {
    const messages = await receiver.receiveMessages(10, {
      maxWaitTimeInMs
    })
    await Promise.all(messages.map(async m => receiver.completeMessage(m)))
    return messages
  } finally {
    await receiver.close()
  }
}

/**
 * Emits the native id of each message a client delivers, just before its transport is given it
 */
const emitDeliveries = (client: ServiceBusClient, delivered: EventEmitter) => {
  const createReceiver = client.createReceiver.bind(client)
  client.createReceiver = (...args: unknown[]) => {
    const receiver = createReceiver(...(args as [string]))
    const subscribe = receiver.subscribe.bind(receiver)
    receiver.subscribe = (handlers, options) =>
      subscribe(
        {
          ...handlers,
          processMessage: async message => {
            delivered.emit(message.messageId as string)
            await handlers.processMessage(message)
          }
        },
        options
      )
    return receiver
  }
}

/**
 * What a transport is prepared with when it's tested without a bus
 */
const plainDependencies = () => ({
  loggerFactory: () => Mock.ofType<Logger>().object,
  messageSerializer: {
    serialize: (message: Message) => JSON.stringify(message),
    deserialize: (body: string) => JSON.parse(body) as Message
  }
})

const readBody = (message: ServiceBusReceivedMessage): Message =>
  JSON.parse((message.body as Buffer).toString('utf8')) as Message

describe('AzureServiceBusTransport', () => {
  const client = createEmulatorClient()
  const administrationClient = createEmulatorAdministrationClient()
  const deadLetterQueueName = `${resourcePrefix}-test-dead-letter`
  const transport = new AzureServiceBusTransport(
    {
      queueName: `${resourcePrefix}-test`,
      deadLetterQueueName,
      // So that the suite can check it finds a missing subscription
      verifySubscriptions: true
    },
    client,
    administrationClient
  )

  beforeAll(async () => {
    // Entities don't survive the emulator restarting, but they do survive an earlier run that failed part way
    await deleteAllEntities(administrationClient)
    await administrationClient.createTopic(systemMessageTopic)
  })

  afterAll(async () => {
    await deleteAllEntities(administrationClient)
    await client.close()
  })

  const publishSystemMessage = async (systemMessageAttribute: string) => {
    const sender = client.createSender(systemMessageTopic)
    await sender.sendMessages({
      body: Buffer.from(JSON.stringify(new TestSystemMessage())),
      contentType: 'application/json',
      applicationProperties: {
        'attributes.systemMessage': systemMessageAttribute
      }
    })
    await sender.close()
  }

  const readAllFromDeadLetterQueue = async (): Promise<
    DeadLetteredMessage[]
  > => {
    const messages = await receiveAll(client, deadLetterQueueName)
    return messages.map(message => ({
      message: readBody(message),
      attributes: toMessageAttributes(message),
      failure: fromFailureHeader(
        message.applicationProperties?.[FAILURE_HEADER] as string | undefined
      )
    }))
  }

  transportTests(
    transport,
    publishSystemMessage,
    systemMessageTopic,
    readAllFromDeadLetterQueue,
    {
      accepted: [
        { large: 'x'.repeat(32_767) },
        { 'a b/é': '😀', number: 1e15, negative: -1.5, flag: false }
      ],
      refused: [
        { large: 'x'.repeat(32_768) },
        { number: 2 ** 64 },
        { list: [] as unknown as string },
        { a: 'x'.repeat(30_000), b: 'x'.repeat(30_000) }
      ]
    },
    { reportsUnreadableMessages: true }
  )

  describe('when a request on the queue has more sticky attributes than can be sent', () => {
    const queueName = `${resourcePrefix}-sendable`
    const maxAttempts = 2
    const logger = Mock.ofType<Logger>()
    let bus: BusInstance
    let dead: ServiceBusReceivedMessage[]
    let numScheduled = 0

    beforeAll(async () => {
      const events = new EventEmitter()
      bus = Bus.configure()
        .withAutoProvision()
        .withLogger(() => logger.object)
        .withMessageTypes(busTestMessageTypes)
        .withTransport(
          new AzureServiceBusTransport(
            { queueName, deadLetterQueueName: `${queueName}-dead-letter` },
            client,
            administrationClient
          )
        )
        .withPersistence(new InMemoryPersistence())
        .withOutbox()
        .withRecoverability(defaultRecoverability({ maxAttempts, delay: 1 }))
        .withHandler(
          handlerFor(TestReplyRequest, async ({ id }, _attributes, ctx) =>
            ctx.reply(new TestReply(id))
          )
        )
        .withHandler(
          handlerFor(TestEvent, () => {
            numScheduled++
            events.emit('scheduled')
          })
        )
        .build()
      await bus.initialize()
      await bus.start()
      const scheduled = once(events, 'scheduled')
      await bus.publish(new TestEvent(), { deliverAfter: 500 })
      // Few enough bytes for it to be received and dead-lettered, but more than the transport sends
      const sender = client.createSender(queueName)
      await sender.sendMessages({
        body: Buffer.from(JSON.stringify(new TestReplyRequest('request'))),
        replyTo: queueName,
        applicationProperties: {
          messageId: 'request',
          'stickyAttributes.a': 'x'.repeat(29_000),
          'stickyAttributes.b': 'x'.repeat(29_001)
        }
      })
      await sender.close()
      dead = await receiveAll(client, `${queueName}-dead-letter`)
      await scheduled
    })

    afterAll(async () => bus.dispose())

    it('should dead-letter the request, naming the attribute', () => {
      expect(dead).toHaveLength(1)
      const failure = fromFailureHeader(
        dead[0].applicationProperties?.[FAILURE_HEADER] as string
      )!
      expect(failure.failedAttempts).toEqual(maxAttempts)
      expect(failure.error.name).toEqual('MessageNotSendable')
      expect(failure.error.message).toContain('its sticky attribute "b"')
    })

    it('should not pause scheduled messages', () => {
      expect(numScheduled).toEqual(1)
      logger.verify(
        l =>
          l.warn(
            It.is<string>(warning => warning.startsWith('Paused')),
            It.isAny()
          ),
        Times.never()
      )
    })
  })

  describe.each<[string, () => MessageAttributes['stickyAttributes'][]]>([
    [
      'text',
      () =>
        [28_600, 28_700, 29_000, 29_300].map(length => ({
          a: 'x'.repeat(27_900),
          b: 'x'.repeat(length)
        }))
    ],
    [
      'integers over 2^53, which are received as text',
      () =>
        [1_100, 1_200, 1_400, 1_531].map(count =>
          Object.fromEntries(
            Array.from({ length: count }, (_, i) => [`k${i}`, 2 ** 63])
          )
        )
    ]
  ])(
    'when a handler fails with a long Chinese error, for messages that carry as much %s as can be sent',
    (_, candidates) => {
      const queueName = `${resourcePrefix}-failure-size`
      const maxAttempts = 2
      let bus: BusInstance
      let numSent = 0
      let dead: ServiceBusReceivedMessage[]

      beforeAll(async () => {
        bus = Bus.configure()
          .withAutoProvision()
          .withLogger(() => Mock.ofType<Logger>().object)
          .withMessageTypes(messageTypes)
          .withTransport(
            new AzureServiceBusTransport(
              { queueName, deadLetterQueueName: `${queueName}-dead-letter` },
              client,
              administrationClient
            )
          )
          .withRecoverability(defaultRecoverability({ maxAttempts, delay: 1 }))
          .withHandler(
            handlerFor(TestCommand, () => {
              throw new Error('漢'.repeat(1_100))
            })
          )
          .build()
        await bus.initialize()
        await bus.start()
        for (const stickyAttributes of candidates()) {
          try {
            await bus.send(new TestCommand('large'), { stickyAttributes })
            numSent++
          } catch (error) {
            expect(error).toBeInstanceOf(MessageNotSendable)
          }
        }
        dead = []
        for (let i = 0; i < 4 && dead.length < numSent; i++) {
          dead.push(...(await receiveAll(client, `${queueName}-dead-letter`)))
        }
      })

      afterAll(async () => {
        await bus.dispose()
        // Other tests need it to be missing
        await administrationClient.deleteTopic(
          'node-ts-bus-azure-service-bus-test-command'
        )
        await administrationClient.deleteQueue(queueName)
        await administrationClient.deleteQueue(`${queueName}-dead-letter`)
      })

      it('should retry then dead-letter each one, with its failure', () => {
        expect(numSent).toBeGreaterThan(0)
        expect(dead).toHaveLength(numSent)
        dead.forEach(({ applicationProperties }) => {
          const failure = fromFailureHeader(
            applicationProperties?.[FAILURE_HEADER]
          )
          expect(failure?.failedAttempts).toEqual(maxAttempts)
          expect(failure?.error.message).toMatch(/^漢+…$/)
        })
      })
    }
  )

  describe('when a handler fails for messages another client sent with almost all the properties Service Bus allows', () => {
    const queueName = `${resourcePrefix}-large-properties`
    const error = new Error('m'.repeat(1_000))
    error.stack = 's'.repeat(4_000)
    const shortenedError = {
      name: 'Error',
      message: expect.stringMatching(/^m{500,}…$/)
    }
    // Named like the parts of a described value, which they aren't
    const text = (length: number) => ({
      value: 'x'.repeat(25_000),
      descriptor: 'x'.repeat(25_000),
      other: 'x'.repeat(length - 50_000)
    })
    const many = (count: number, value: string) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [i, value]))
    const messages = {
      'with room for the failure': text(50_000),
      'with room for some of the failure': text(63_000),
      'with no room for the failure': text(65_250),
      'with an earlier failure and no room for another': {
        ...text(65_000),
        [FAILURE_HEADER]: 'the earlier failure'
      },
      // Each is far larger than the text it's read as
      'of a described type': many(1_330, amqpValue.dateTimeOffset(2n ** 60n)),
      // Read as text, so a copy is larger than the original
      'too large to retry at once': many(3_500, amqpValue.long(-(2n ** 60n))),
      'too large to retry later': many(3_500, amqpValue.long(-(2n ** 60n))),
      // Service Bus accepts some of these copies, then never delivers them
      ...Object.fromEntries(
        [65_250, 65_260, 65_270, 65_280, 65_290, 65_300].map(length => [
          `too large to retry later, with ${length} bytes`,
          text(length)
        ])
      )
    }
    const names = Object.keys(messages)
    const logger = Mock.ofType<Logger>()
    const numHandled: Record<string, number> = {}
    const dead: Record<string, ServiceBusReceivedMessage | undefined> = {}
    let replayed: ServiceBusReceivedMessage | undefined
    let bus: BusInstance

    const failureOf = (message: ServiceBusReceivedMessage | undefined) =>
      fromFailureHeader(message?.applicationProperties?.[FAILURE_HEADER])

    beforeAll(async () => {
      bus = Bus.configure()
        .withAutoProvision()
        .withLogger(() => logger.object)
        .withMessageTypes(messageTypes)
        .withTransport(
          new AzureServiceBusTransport(
            { queueName, deadLetterQueueName: `${queueName}-dead-letter` },
            client,
            administrationClient
          )
        )
        .withRecoverability(({ message }) => {
          const { value } = message as TestCommand
          return value.startsWith('too large to retry')
            ? retry(value.includes('later') ? 100 : 0)
            : deadLetter()
        })
        .withHandler(
          handlerFor(TestCommand, ({ value }) => {
            numHandled[value] = (numHandled[value] ?? 0) + 1
            throw error
          })
        )
        .build()
      await bus.initialize()
      await bus.start()

      const sender = client.createSender(queueName)
      for (const name of names) {
        await sender.sendMessages({
          body: Buffer.from(JSON.stringify(new TestCommand(name))),
          messageId: name,
          applicationProperties: messages[name as keyof typeof messages]
        })
      }
      for (let i = 0; i < 5 && Object.keys(dead).length < names.length; i++) {
        for (const message of await receiveAll(
          client,
          `${queueName}-dead-letter`
        )) {
          dead[(readBody(message) as TestCommand).value] = message
        }
      }
      const original = dead['with room for some of the failure']
      if (original) {
        await sender.sendMessages({
          body: original.body as Buffer,
          applicationProperties: original.applicationProperties
        })
        replayed = (await receiveAll(client, `${queueName}-dead-letter`))[0]
      }
      await sender.close()
    })

    afterAll(async () => {
      await bus.dispose()
      // Other tests need it to be missing
      await administrationClient.deleteTopic(
        'node-ts-bus-azure-service-bus-test-command'
      )
      await administrationClient.deleteQueue(queueName)
      await administrationClient.deleteQueue(`${queueName}-dead-letter`)
    })

    it.each(names)('should handle once and dead-letter one %s', name => {
      expect(dead[name]?.messageId).toEqual(name)
      const isReplayed = name === 'with room for some of the failure'
      expect(numHandled[name]).toEqual(isReplayed ? 2 : 1)
    })

    it('should measure a message the client gives as Service Bus has it', () => {
      // The client's own field, which nothing else has the original types in
      const raw = dead['of a described type']?._rawAmqpMessage
      expect(raw?.applicationProperties?.[0]).toHaveProperty('descriptor')
      expect(raw?.messageAnnotations).toHaveProperty('x-opt-deadletter-source')
    })

    it('should keep the whole failure when there is room for it', () => {
      const message = dead['with room for the failure']
      expect(failureOf(message)?.error).toEqual({
        name: 'Error',
        message: error.message,
        stack: error.stack
      })
      expect(message?.deadLetterErrorDescription).toEqual(error.message)
    })

    it('should leave out the stack, then shorten the message, to fit', () => {
      const message = dead['with room for some of the failure']
      expect(failureOf(message)?.error).toEqual(shortenedError)
      expect(message?.deadLetterReason).toEqual('Error')
    })

    it('should only give the reason when there is no room for a failure', () => {
      const message = dead['with no room for the failure']
      expect(message?.deadLetterReason).toEqual('Error')
      expect(message?.applicationProperties).not.toHaveProperty(FAILURE_HEADER)
    })

    it('should not keep an earlier failure as if it were this one', () => {
      const message = dead['with an earlier failure and no room for another']
      expect(message?.deadLetterReason).toEqual('Error')
      expect(message?.applicationProperties?.[FAILURE_HEADER]).toEqual('')
    })

    it('should log the failure it left out, naming the message', () => {
      logger.verify(
        l =>
          l.warn(
            It.is<string>(warning => warning.includes(FAILURE_HEADER)),
            It.is<{ messageId: string; failure: MessageFailure }>(
              ({ messageId, failure }) =>
                messageId === 'with no room for the failure' &&
                failure.error.stack === error.stack
            )
          ),
        Times.once()
      )
    })

    it.each(['too large to retry at once', 'too large to retry later'])(
      'should say why the handler failed for one %s',
      name => {
        const failure = failureOf(dead[name])
        expect(failure?.error.message).toEqual(error.message)
        expect(failure?.failedAttempts).toEqual(1)
      }
    )

    it('should dead-letter one again when it is replayed as it is', () => {
      expect(failureOf(replayed)?.error).toEqual(shortenedError)
    })
  })

  describe('when small messages are retried at the same time as several that are too large to retry', () => {
    const queueName = `${resourcePrefix}-large-neighbours`
    // The size of each body. Service Bus allows 262,144 bytes with the properties, and a copy has more of those.
    const large = {
      'nearly too large': 261_950,
      'too large 1': 262_090,
      'too large 2': 262_090,
      'too large 3': 262_090
    }
    const small = Array.from({ length: 40 }, (_, i) => `small ${i}`)
    const handledAgain = [...small, 'nearly too large']
    const error = new Error('The first attempt fails')
    // Dead-lettering adds to a message that's as large as Service Bus allows
    error.stack = 's'.repeat(4_000)
    const numHandled: Record<string, number> = {}
    const dead: Record<string, MessageFailure | undefined> = {}
    let bus: BusInstance

    const isTooLarge = (name: string) => name.startsWith('too large')
    const nameOf = ({ value }: TestCommand) => value.trimEnd()
    const toBody = (name: string, size = 0) => {
      const { length } = JSON.stringify(new TestCommand(name))
      const value = name + ' '.repeat(Math.max(0, size - length))
      return Buffer.from(JSON.stringify(new TestCommand(value)))
    }

    beforeAll(async () => {
      bus = Bus.configure()
        .withAutoProvision()
        .withConcurrency(10)
        .withLogger(() => Mock.ofType<Logger>().object)
        .withMessageTypes(messageTypes)
        .withTransport(
          new AzureServiceBusTransport(
            {
              queueName,
              deadLetterQueueName: `${queueName}-dead-letter`,
              // The emulator may throttle a copy. Its original is then delivered again once its lock expires.
              lockDuration: 'PT10S',
              maxAutoLockRenewalDurationInMs: 1_000
            },
            client,
            administrationClient
          )
        )
        .withRecoverability(() => retry(200))
        .withHandler(
          handlerFor(TestCommand, command => {
            const name = nameOf(command)
            numHandled[name] = (numHandled[name] ?? 0) + 1
            if (numHandled[name] === 1 || isTooLarge(name)) {
              throw error
            }
          })
        )
        .build()
      await bus.initialize()

      const sender = client.createSender(queueName)
      const largeNames = Object.keys(large) as (keyof typeof large)[]
      for (const [i, name] of small.entries()) {
        await sender.sendMessages({ body: toBody(name) })
        if (i % 10 === 5) {
          const largeName = largeNames[(i - 5) / 10]
          await sender.sendMessages({
            body: toBody(largeName, large[largeName])
          })
        }
      }
      await sender.close()
      await bus.start()

      const isFinished = () =>
        [...small, ...largeNames].every(
          name => name in dead || (numHandled[name] >= 2 && !isTooLarge(name))
        )
      for (let i = 0; i < 9 && !isFinished(); i++) {
        for (const message of await receiveAll(
          client,
          `${queueName}-dead-letter`
        )) {
          dead[nameOf(readBody(message) as TestCommand)] = fromFailureHeader(
            message.applicationProperties?.[FAILURE_HEADER]
          )
        }
      }
    }, 120_000)

    afterAll(async () => {
      await bus.dispose()
      // Other tests need it to be missing
      await administrationClient.deleteTopic(
        'node-ts-bus-azure-service-bus-test-command'
      )
      await administrationClient.deleteQueue(queueName)
      await administrationClient.deleteQueue(`${queueName}-dead-letter`)
    })

    it('should only dead-letter the ones that are too large, with why the handler failed', () => {
      expect(Object.keys(dead).sort()).toEqual([
        'too large 1',
        'too large 2',
        'too large 3'
      ])
      Object.values(dead).forEach(failure =>
        expect(failure?.error).toEqual({
          name: 'Error',
          message: error.message,
          stack: error.stack
        })
      )
    })

    it('should handle every other message again', () => {
      expect(handledAgain.filter(name => !(numHandled[name] >= 2))).toEqual([])
    })
  })

  describe('when messages delivered one after the other are settled differently at the same moment', () => {
    const queueName = `${resourcePrefix}-same-moment`
    const deadLetters = `${queueName}-dead-letter`
    const values = ['delete 1', 'fail 2', 'fail 3', 'delete 4', 'fail 5']
    let dead: string[]
    let left: ServiceBusReceivedMessage[]

    beforeAll(async () => {
      await administrationClient.createQueue(deadLetters)
      await administrationClient.createQueue(queueName, {
        forwardDeadLetteredMessagesTo: deadLetters
      })
      const sut = new AzureServiceBusTransport({ queueName }, client)
      sut.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object,
        messageSerializer: {
          serialize: (message: Message) => JSON.stringify(message),
          deserialize: (body: string) => JSON.parse(body) as Message
        }
      })
      await sut.connect({ concurrency: values.length })
      await sut.start()
      const received = []
      for (const value of values) {
        await sut.sendToAddress(queueName, new TestCommand(value))
        received.push((await sut.readNextMessage())!)
      }
      await Promise.all(
        received.map(async message => {
          const { value } = message.domainMessage as TestCommand
          await (value.startsWith('delete')
            ? sut.deleteMessage(message)
            : sut.fail(message, {
                error: { name: 'Error', message: value },
                failedAttempts: 1,
                endpoint: queueName,
                messageId: undefined,
                failedAt: new Date().toISOString()
              }))
        })
      )
      await sut.stop()
      await sut.dispose()
      const messages = await receiveAll(client, deadLetters)
      dead = messages.map(
        message =>
          `${(readBody(message) as TestCommand).value}: ${message.deadLetterErrorDescription}`
      )
      left = await receiveAll(client, queueName)
    })

    afterAll(async () => {
      await administrationClient.deleteQueue(queueName)
      await administrationClient.deleteQueue(deadLetters)
    })

    it('should dead-letter each one that failed, with its own failure, and no other', () => {
      expect(dead.sort()).toEqual([
        'fail 2: fail 2',
        'fail 3: fail 3',
        'fail 5: fail 5'
      ])
      expect(left).toHaveLength(0)
    })
  })

  describe('when a bus initializes before its resources are provisioned', () => {
    const queueName = `${resourcePrefix}-unprovisioned`
    let bus: BusInstance
    let error: unknown
    let queueCreated: boolean

    beforeAll(async () => {
      bus = Bus.configure()
        .withMessageTypes(messageTypes)
        .withTransport(
          new AzureServiceBusTransport(
            { queueName, deadLetterQueueName: `${queueName}-dead-letter` },
            client,
            administrationClient
          )
        )
        .withLogger(() => Mock.ofType<Logger>().object)
        .withHandler(handlerFor(TestCommand, () => undefined))
        .build()
      error = await bus.initialize().catch((e: unknown) => e)
      queueCreated = await administrationClient.queueExists(queueName)
    })

    afterAll(async () => bus.dispose())

    it('should fail with ResourcesNotProvisioned, naming the missing queue', () => {
      expect(error).toBeInstanceOf(ResourcesNotProvisioned)
      expect((error as ResourcesNotProvisioned).missingResources).toEqual([
        `Service Bus queue ${queueName}`
      ])
    })

    it('should not create the queue', () => {
      expect(queueCreated).toEqual(false)
    })
  })

  describe('when a bus that verifies subscriptions initializes without them', () => {
    const queueName = `${resourcePrefix}-unsubscribed`
    let bus: BusInstance
    let error: unknown

    beforeAll(async () => {
      await administrationClient.createQueue(queueName)
      bus = Bus.configure()
        .withMessageTypes(messageTypes)
        .withTransport(
          new AzureServiceBusTransport(
            {
              queueName,
              deadLetterQueueName: `${queueName}-dead-letter`,
              verifySubscriptions: true
            },
            client,
            administrationClient
          )
        )
        .withLogger(() => Mock.ofType<Logger>().object)
        .withHandler(handlerFor(TestCommand, () => undefined))
        .build()
      error = await bus.initialize().catch((e: unknown) => e)
    })

    afterAll(async () => {
      await bus.dispose()
      await administrationClient.deleteQueue(queueName)
    })

    it('should name the dead letter queue, topic and subscription that are missing', () => {
      expect(error).toBeInstanceOf(ResourcesNotProvisioned)
      expect((error as ResourcesNotProvisioned).missingResources).toEqual([
        `Service Bus queue ${queueName}-dead-letter`,
        'Service Bus topic node-ts-bus-azure-service-bus-test-command',
        `Service Bus subscription ${queueName} on topic node-ts-bus-azure-service-bus-test-command`
      ])
    })
  })

  describe('when a dry run is provisioned', () => {
    const queueName = `${resourcePrefix}-dry-run`
    let plans: ProvisioningPlan[]
    let queueCreated: boolean

    beforeAll(async () => {
      const bus = Bus.configure()
        .withMessageTypes(messageTypes)
        .withTransport(
          new AzureServiceBusTransport(
            { queueName, deadLetterQueueName: `${queueName}-dead-letter` },
            client,
            administrationClient
          )
        )
        .withLogger(() => Mock.ofType<Logger>().object)
        .withHandler(handlerFor(TestCommand, () => undefined))
        .build()
      plans = await bus.provision({ dryRun: true })
      await bus.dispose()
      queueCreated = await administrationClient.queueExists(queueName)
    })

    it('should plan the queue', () => {
      expect(plans[0].resources).toContainEqual(
        expect.objectContaining({
          type: 'azure-service-bus-queue',
          name: queueName
        })
      )
    })

    it('should plan the role assignments the service needs at runtime', () => {
      expect(plans[0].runtimePermissions?.format).toEqual('azure-rbac')
    })

    it('should not create it', () => {
      expect(queueCreated).toEqual(false)
    })
  })

  describe('when provisioning a subscription that exists and forwards elsewhere', () => {
    const queueName = `${resourcePrefix}-resync`
    const topicName = 'node-ts-bus-azure-service-bus-test-command'
    let forwardTo: string | undefined
    let forwardDeadLetteredMessagesTo: string | undefined

    beforeAll(async () => {
      await administrationClient.createTopic(topicName)
      await administrationClient.createSubscription(topicName, queueName)
      const bus = Bus.configure()
        .withMessageTypes(messageTypes)
        .withTransport(
          new AzureServiceBusTransport(
            { queueName, deadLetterQueueName: `${queueName}-dead-letter` },
            client,
            administrationClient
          )
        )
        .withLogger(() => Mock.ofType<Logger>().object)
        .withHandler(handlerFor(TestCommand, () => undefined))
        .build()
      // Twice, to check provisioning what exists doesn't fail
      await bus.provision()
      await bus.provision()
      await bus.dispose()
      ;({ forwardTo, forwardDeadLetteredMessagesTo } =
        await administrationClient.getSubscription(topicName, queueName))
    })

    afterAll(async () => {
      await administrationClient.deleteTopic(topicName)
      await administrationClient.deleteQueue(queueName)
      await administrationClient.deleteQueue(`${queueName}-dead-letter`)
    })

    it('should make it forward to the service queue', () => {
      expect(forwardTo?.toLowerCase()).toMatch(new RegExp(`${queueName}$`))
    })

    it('should make it forward its dead letters to the dead letter queue', () => {
      expect(forwardDeadLetteredMessagesTo?.toLowerCase()).toMatch(
        new RegExp(`${queueName}-dead-letter$`)
      )
    })
  })

  describe('when a bus that provisioned at startup sends a message', () => {
    const queueName = `${resourcePrefix}-known-topics`
    const createdTopics: string[] = []

    beforeAll(async () => {
      const countingClient = createEmulatorAdministrationClient()
      const createTopic = countingClient.createTopic.bind(countingClient)
      countingClient.createTopic = async (topicName, ...options) => {
        createdTopics.push(topicName)
        return createTopic(topicName, ...options)
      }
      const bus = Bus.configure()
        .withAutoProvision()
        .withMessageTypes(messageTypes)
        .withTransport(
          new AzureServiceBusTransport({ queueName }, client, countingClient)
        )
        .withLogger(() => Mock.ofType<Logger>().object)
        .asSendOnly()
        .build()
      await bus.initialize()
      await bus.send(new TestCommand('provisioned'))
      const unprovisioned = new TestSystemMessage()
      await bus.publish(unprovisioned)
      await bus.publish(unprovisioned)
      await bus.dispose()
    })

    afterAll(async () => {
      for (const topicName of new Set(createdTopics)) {
        await administrationClient.deleteTopic(topicName)
      }
    })

    it('should create the topic of each message once', () => {
      expect(createdTopics.sort()).toEqual(
        [TestCommand.NAME, TestSystemMessage.NAME].map(resolveTopicName).sort()
      )
    })
  })

  describe('when outgoing middleware sets headers', () => {
    const queueName = `${resourcePrefix}-headers`
    const headersDeadLetterQueueName = `${queueName}-dead-letter`
    let bus: BusInstance
    let receivedProperties: Record<string, unknown> | undefined
    let deadLetterProperties: Record<string, unknown> | undefined
    let deadLetterFailure: MessageFailure | undefined
    let reservedHeaderError: unknown

    beforeAll(async () => {
      const handled = new EventEmitter()
      let sendReservedHeader = true
      bus = Bus.configure()
        .withMessageTypes(messageTypes)
        .withTransport(
          new AzureServiceBusTransport(
            { queueName, deadLetterQueueName: headersDeadLetterQueueName },
            client,
            administrationClient
          )
        )
        .withLogger(() => Mock.ofType<Logger>().object)
        .withAutoProvision()
        .withMiddleware({
          outgoing: async (context, next) => {
            if (sendReservedHeader) {
              context.headers.sentAt = 'from-a-header'
            } else {
              context.headers['x-tenant'] = 'acme'
              context.headers['x-priority'] = 3
            }
            await next()
          },
          incoming: async (context, next) => {
            const raw = context.transportMessage
              .raw as ServiceBusReceivedMessage
            receivedProperties = raw.applicationProperties
            await next()
            handled.emit('received')
          }
        })
        .withHandler(
          // Fails the message, to check its headers survive the dead letter queue
          handlerFor(TestCommand, async (_m, _a, ctx) => ctx.failMessage())
        )
        .build()
      await bus.initialize()
      await bus.start()

      reservedHeaderError = await bus
        .send(new TestCommand('reserved'))
        .catch((error: unknown) => error)
      sendReservedHeader = false

      const received = once(handled, 'received')
      await bus.send(new TestCommand('headers'))
      await received

      const [deadLetter] = await receiveAll(client, headersDeadLetterQueueName)
      deadLetterProperties = deadLetter?.applicationProperties
      deadLetterFailure = fromFailureHeader(
        deadLetterProperties?.[FAILURE_HEADER] as string | undefined
      )
    })

    afterAll(async () => {
      await bus.dispose()
      await administrationClient.deleteTopic(
        'node-ts-bus-azure-service-bus-test-command'
      )
      await administrationClient.deleteQueue(queueName)
      await administrationClient.deleteQueue(headersDeadLetterQueueName)
    })

    it('should send each header as an application property under its own name', () => {
      expect(receivedProperties).toMatchObject({
        'x-tenant': 'acme',
        'x-priority': 3
      })
    })

    it('should keep the headers when the message is forwarded to the dead letter queue', () => {
      expect(deadLetterProperties).toMatchObject({ 'x-tenant': 'acme' })
    })

    it('should keep the failure metadata when the message is forwarded to the dead letter queue', () => {
      expect(deadLetterFailure).toMatchObject({ endpoint: queueName })
    })

    it('should throw TransportHeaderReserved for a name the transport writes itself', () => {
      expect(reservedHeaderError).toBeInstanceOf(TransportHeaderReserved)
      expect(reservedHeaderError).toMatchObject({
        headerName: 'sentAt',
        transportName: 'AzureServiceBusTransport'
      })
    })
  })

  describe('when retrying messages another client sent as AMQP values', () => {
    const queueName = `${resourcePrefix}-value-bodies`
    const command = new TestCommand('value-body')
    const attempts: Record<string, number[]> = { string: [], object: [] }
    let bus: BusInstance

    beforeAll(async () => {
      const handled = new EventEmitter()
      bus = Bus.configure()
        .withMessageTypes(messageTypes)
        .withTransport(
          new AzureServiceBusTransport(
            { queueName, deadLetterQueueName: `${queueName}-dead-letter` },
            client,
            administrationClient
          )
        )
        .withLogger(() => Mock.ofType<Logger>().object)
        .withAutoProvision()
        .withRecoverability(() => retry(0))
        .withHandler(
          handlerFor(TestCommand, async (_, { attributes }, ctx) => {
            const seen = attempts[attributes.form as string]
            seen.push(seen.length)
            if (seen.length < 4) {
              return ctx.returnMessage()
            }
            handled.emit(attributes.form as string)
          })
        )
        .build()
      await bus.initialize()
      await bus.start()

      const received = Promise.all([
        once(handled, 'string'),
        once(handled, 'object')
      ])
      const sender = client.createSender(queueName)
      const bodies = { string: JSON.stringify(command), object: { ...command } }
      for (const [form, body] of Object.entries(bodies)) {
        await sender.sendMessages({
          body,
          bodyType: 'value',
          applicationProperties: { 'attributes.form': form }
        })
      }
      await sender.close()
      await received
    })

    afterAll(async () => {
      await bus.dispose()
      await administrationClient.deleteTopic(
        'node-ts-bus-azure-service-bus-test-command'
      )
      await administrationClient.deleteQueue(queueName)
      await administrationClient.deleteQueue(`${queueName}-dead-letter`)
    })

    it('should handle a string body on every attempt', () => {
      expect(attempts.string).toHaveLength(4)
    })

    it('should handle an object body on every attempt', () => {
      expect(attempts.object).toHaveLength(4)
    })
  })

  describe('when another platform sends properties of types JavaScript has none for', () => {
    const queueName = `${resourcePrefix}-property-types`
    const typesDeadLetterQueueName = `${queueName}-dead-letter`
    const uuid = '00112233-4455-6677-8899-aabbccddeeff'
    const values = {
      long: amqpValue.long(2n ** 53n + 2n ** 48n + 1n),
      negativeLong: amqpValue.long(-(2n ** 60n)),
      smallLong: amqpValue.long(42n),
      ulong: amqpValue.ulong(2n ** 63n + 1n),
      uuid: amqpValue.uuid(uuid),
      decimal: amqpValue.decimal(1995n, 2),
      wholeDecimal: amqpValue.decimal(2n ** 96n - 1n, 0),
      smallestDecimal: amqpValue.decimal(1n, 28, true),
      hugeDouble: amqpValue.double(1e300),
      wholeDouble: amqpValue.double(2 ** 60),
      notANumber: amqpValue.double(NaN),
      dateTimeOffset: amqpValue.dateTimeOffset(638000000000000001n),
      timestamp: amqpValue.timestamp(1_767_000_000_000)
    }
    const expected = {
      long: '9288674231451649',
      negativeLong: '-1152921504606846976',
      smallLong: 42,
      ulong: '9223372036854775809',
      uuid,
      decimal: '19.95',
      wholeDecimal: '79228162514264337593543950335',
      smallestDecimal: '-0.0000000000000000000000000001',
      hugeDouble: '1e+300',
      wholeDouble: '1152921504606847000',
      notANumber: 'NaN',
      dateTimeOffset: '638000000000000001',
      timestamp: 1_767_000_000_000
    }
    const received: Record<string, MessageAttributes[]> = {}
    const receivedHeaders: unknown[] = []
    let deadLetters: Record<string, ServiceBusReceivedMessage>
    let bus: BusInstance

    beforeAll(async () => {
      const handled = new EventEmitter()
      bus = Bus.configure()
        .withMessageTypes(messageTypes)
        .withTransport(
          new AzureServiceBusTransport(
            { queueName, deadLetterQueueName: typesDeadLetterQueueName },
            client,
            administrationClient
          )
        )
        .withLogger(() => Mock.ofType<Logger>().object)
        .withAutoProvision()
        .withRecoverability(({ failedAttempts }) =>
          failedAttempts < 3 ? retry(0) : deadLetter()
        )
        .withMiddleware({
          incoming: async ({ transportMessage }, next) => {
            const raw = transportMessage.raw as ServiceBusReceivedMessage
            if (raw.applicationProperties?.['x-uuid']) {
              receivedHeaders.push(raw.applicationProperties['x-uuid'])
            }
            await next()
          }
        })
        .withHandler(
          handlerFor(TestCommand, async ({ value }, attributes, ctx) => {
            received[value] = [...(received[value] ?? []), attributes]
            if (value === 'fails at once') {
              return ctx.failMessage()
            }
            if (value === 'always throws') {
              throw new Error('Always throws')
            }
            if (value === 'sends') {
              await ctx.send(new TestCommand('sent'))
              return ctx.reply(new TestCommand('replied'))
            }
            handled.emit(value)
          })
        )
        .build()
      await bus.initialize()
      await bus.start()

      const inherited = Promise.all([
        once(handled, 'sent'),
        once(handled, 'replied')
      ])
      const prefixed = (prefix: string) =>
        Object.fromEntries(
          Object.entries(values).map(([key, value]) => [prefix + key, value])
        )
      const sender = client.createSender(queueName)
      for (const value of ['fails at once', 'always throws', 'sends']) {
        await sender.sendMessages({
          body: Buffer.from(JSON.stringify(new TestCommand(value))),
          // The client sends 16 bytes as a uuid
          correlationId: Buffer.from(uuid.replaceAll('-', ''), 'hex'),
          replyTo: queueName,
          applicationProperties: {
            ...prefixed('attributes.'),
            ...prefixed('stickyAttributes.'),
            'x-uuid': values.uuid
          }
        })
      }
      await sender.close()
      await inherited

      deadLetters = {}
      while (Object.keys(deadLetters).length < 2) {
        for (const message of await receiveAll(
          client,
          typesDeadLetterQueueName
        )) {
          deadLetters[(readBody(message) as TestCommand).value] = message
        }
      }
    })

    afterAll(async () => {
      await bus.dispose()
      await administrationClient.deleteTopic(
        'node-ts-bus-azure-service-bus-test-command'
      )
      await administrationClient.deleteQueue(queueName)
      await administrationClient.deleteQueue(typesDeadLetterQueueName)
    })

    it('should retry the message until the policy dead-letters it', () => {
      expect(received['always throws']).toHaveLength(3)
      expect(
        fromFailureHeader(
          deadLetters['always throws'].applicationProperties?.[
            FAILURE_HEADER
          ] as string
        )
      ).toMatchObject({ failedAttempts: 3 })
    })

    it.each([0, 1, 2])(
      'should read the same attributes on attempt %i',
      attempt => {
        expect(received['always throws'][attempt]).toMatchObject({
          attributes: expected,
          stickyAttributes: expected,
          correlationId: uuid
        })
      }
    )

    it('should give middleware the same header on every attempt', () => {
      // One for the message that fails at once, one for the one that sends, and one for each of the three attempts
      expect(receivedHeaders).toEqual(Array(5).fill(uuid))
    })

    it.each(['sent', 'replied'])(
      'should send what the handler %s with the sticky attributes and correlation id it inherits',
      value => {
        expect(received[value]).toEqual([
          expect.objectContaining({
            stickyAttributes: expected,
            correlationId: uuid
          })
        ])
      }
    )

    it('should keep the types of a message that is dead-lettered without a retry', () => {
      // The client gives a uuid as its bytes
      expect(
        typeof deadLetters['fails at once'].applicationProperties?.['x-uuid']
      ).toEqual('object')
    })
  })

  describe('when a requester sends a binary correlation id', () => {
    const queueName = `${resourcePrefix}-binary-ids`
    const replyQueueName = `${queueName}-replies`
    // 7, 8 and 16 bytes, the last two being the lengths of a long and a uuid
    const correlationIds = ['order-1', 'order-12', 'order-1234567890']
    let replies: ServiceBusReceivedMessage[] = []
    let bus: BusInstance

    beforeAll(async () => {
      bus = Bus.configure()
        .withMessageTypes(messageTypes)
        .withTransport(
          new AzureServiceBusTransport(
            { queueName, deadLetterQueueName: `${queueName}-dead-letter` },
            client,
            administrationClient
          )
        )
        .withLogger(() => Mock.ofType<Logger>().object)
        .withAutoProvision()
        .withHandler(
          handlerFor(TestCommand, async ({ value }, _, ctx) =>
            ctx.reply(new TestCommand(value))
          )
        )
        .build()
      await bus.initialize()
      await bus.start()
      await administrationClient.createQueue(replyQueueName)

      const sender = client.createSender(queueName)
      for (const correlationId of correlationIds) {
        await sender.sendMessages({
          body: Buffer.from(JSON.stringify(new TestCommand(correlationId))),
          bodyType: 'data',
          properties: {
            correlationId: amqpBinaryId(correlationId),
            replyTo: replyQueueName
          }
        })
      }
      await sender.close()

      while (replies.length < correlationIds.length) {
        replies = replies.concat(await receiveAll(client, replyQueueName))
      }
    })

    afterAll(async () => {
      await bus.dispose()
      await administrationClient.deleteTopic(
        'node-ts-bus-azure-service-bus-test-command'
      )
      await administrationClient.deleteQueue(queueName)
      await administrationClient.deleteQueue(`${queueName}-dead-letter`)
      await administrationClient.deleteQueue(replyQueueName)
    })

    it.each(correlationIds)(
      'should reply with the correlation id %s unchanged',
      correlationId => {
        const reply = replies.find(
          message => (readBody(message) as TestCommand).value === correlationId
        )
        expect(reply?.correlationId).toEqual(correlationId)
      }
    )
  })

  describe('when the connection drops while messages are held', () => {
    const deadLetters = `${resourcePrefix}-reconnect-dead-letter`
    // Longer than the test, so nothing is delivered again by a lock expiring
    const lockDuration = 'PT1M'
    const delivered = new EventEmitter()
    let proxiedClient: ServiceBusClient
    let proxy: TcpProxy
    let sut: AzureServiceBusTransport
    // A queue for each test, since the client carries on peeking a queue from where it got to
    let queueName: string
    let queues = 0

    /**
     * Sends a message without the proxy, and waits for the transport's receiver to be given it
     */
    const deliver = async (messageId: string) => {
      const arrived = once(delivered, messageId)
      const sender = client.createSender(queueName)
      await sender.sendMessages({
        body: Buffer.from(JSON.stringify(new TestCommand(messageId))),
        messageId
      })
      await sender.close()
      await arrived
    }

    /**
     * Cuts the connection, and waits until a message arrives on the new link
     */
    const reconnect = async () => {
      proxy.cut()
      await deliver('after-reconnect')
    }

    /**
     * Lists the messages on the queue, including locked ones
     */
    const peekAll = async () => {
      const receiver = client.createReceiver(queueName)
      const messages = await receiver.peekMessages(10)
      await receiver.close()
      return messages.map(({ messageId }) => messageId)
    }

    beforeAll(async () => {
      await administrationClient.createQueue(deadLetters)
    })

    afterAll(async () => administrationClient.deleteQueue(deadLetters))

    beforeEach(async () => {
      queueName = `${resourcePrefix}-reconnect-${++queues}`
      await administrationClient.createQueue(queueName, {
        lockDuration,
        forwardDeadLetteredMessagesTo: deadLetters
      })
      ;({ client: proxiedClient, proxy } = await createProxiedEmulatorClient())
      emitDeliveries(proxiedClient, delivered)
      sut = new AzureServiceBusTransport({ queueName }, proxiedClient)
      sut.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object,
        messageSerializer: {
          serialize: message => JSON.stringify(message),
          deserialize: body => JSON.parse(body) as Message
        }
      })
      await sut.connect({ concurrency: 1 })
      await sut.start()
      await deliver('held')
    })

    afterEach(async () => {
      await sut.stop()
      await sut.dispose()
      await proxiedClient.close()
      await proxy.close()
      await administrationClient.deleteQueue(queueName)
    })

    // Settling relies on this part of the client's messages, which its types leave out. If it changes, settling after a
    // reconnect still works, but only after the 10 second limit.
    it('should see the link that delivered a message close', async () => {
      const message = await sut.readNextMessage()
      const { delivery } = message!.raw as {
        delivery?: { link?: { is_open?: () => boolean } }
      }
      expect(delivery?.link?.is_open?.()).toBe(true)
      await reconnect()
      expect(delivery?.link?.is_open?.()).toBe(false)
      await sut.deleteMessage(message!)
    })

    it('should delete a message that was being handled', async () => {
      const message = await sut.readNextMessage()
      await reconnect()
      await sut.deleteMessage(message!)
      expect(await peekAll()).toEqual(['after-reconnect'])
    })

    it('should return a message that was being handled, as one copy', async () => {
      const message = await sut.readNextMessage()
      await reconnect()
      await sut.returnMessage(message!, 60_000)
      expect(await peekAll()).toEqual([
        'after-reconnect',
        expect.stringMatching(/^held:\d+:1$/)
      ])
    })

    it('should fail a message that was being handled, with its failure metadata', async () => {
      const message = await sut.readNextMessage()
      await reconnect()
      await sut.fail(message!, {
        error: { name: 'ValidationError', message: 'Bad input' },
        failedAttempts: 1,
        endpoint: queueName,
        messageId: 'held',
        failedAt: new Date().toISOString()
      })
      const [deadLetter] = await receiveAll(client, deadLetters)
      expect(deadLetter).toMatchObject({
        messageId: 'held',
        deadLetterReason: 'ValidationError'
      })
      expect(
        fromFailureHeader(
          deadLetter.applicationProperties?.[FAILURE_HEADER] as string
        )
      ).toMatchObject({ endpoint: queueName })
      expect(await peekAll()).toEqual(['after-reconnect'])
    })

    it('should abandon messages that were not read when it stops, so they are delivered again at once', async () => {
      await reconnect()
      await sut.stop()
      const messages = await receiveAll(client, queueName)
      expect(messages.map(({ messageId }) => messageId).sort()).toEqual([
        'after-reconnect',
        'held'
      ])
    })
  })

  describe('when messages are sent while the connection is down', () => {
    const queueName = `${resourcePrefix}-send-limit`
    let error: unknown
    let received: string[]

    beforeAll(async () => {
      await administrationClient.createQueue(queueName)
      const { client: proxiedClient, proxy } =
        await createProxiedEmulatorClient({
          // By default each attempt takes up to 60 seconds, with 30 seconds between them
          retryOptions: {
            timeoutInMs: 2_000,
            retryDelayInMs: 100,
            maxRetries: 1_000
          }
        })
      const sut = new AzureServiceBusTransport({ queueName }, proxiedClient)
      sut.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object,
        messageSerializer: {
          serialize: message => JSON.stringify(message),
          deserialize: body => JSON.parse(body) as Message
        }
      })
      await sut.connect({ concurrency: 1 })
      const send = async (value: string, options?: TransportSendOptions) =>
        sut.sendToAddress(queueName, new TestCommand(value), undefined, options)

      await send('before')
      proxy.takeDown()
      const waiting = send('without a time limit')
      error = await send('with a time limit', { timeoutMs: 1_000 }).catch(
        (e: unknown) => e
      )
      proxy.restore()
      await waiting
      received = (await receiveAll(client, queueName)).map(
        message => (readBody(message) as TestCommand).value
      )
      await sut.dispose()
      await proxiedClient.close()
      await proxy.close()
      await administrationClient.deleteQueue(queueName)
    })

    it('should make no more attempts to send a message once its time limit is up', () => {
      expect(error).toMatchObject({ name: 'AbortError' })
    })

    it('should only send the one without a time limit once the connection is back', () => {
      expect(received).toEqual(['before', 'without a time limit'])
    })
  })

  describe('when the connection stalls after a message is written to it', () => {
    const queueName = `${resourcePrefix}-stalled-answer`
    let outcome: unknown
    let received: string[]

    beforeAll(async () => {
      await administrationClient.createQueue(queueName)
      const { client: proxiedClient, proxy } =
        await createProxiedEmulatorClient()
      const sut = new AzureServiceBusTransport({ queueName }, proxiedClient)
      sut.prepare(plainDependencies())
      await sut.connect({ concurrency: 1 })
      const send = async (value: string, options?: TransportSendOptions) =>
        sut.sendToAddress(queueName, new TestCommand(value), undefined, options)

      await send('before')
      proxy.stall()
      const sending = send('written', { timeoutMs: 500 }).then(
        () => 'sent',
        (e: unknown) => e
      )
      await elapse(1_000)
      proxy.resume()
      outcome = await sending
      received = (await receiveAll(client, queueName)).map(
        message => (readBody(message) as TestCommand).value
      )
      await sut.dispose()
      await proxiedClient.close()
      await proxy.close()
      await administrationClient.deleteQueue(queueName)
    })

    it('should still report that it was sent after its time limit, so the bus does not send it again', () => {
      expect(outcome).toEqual('sent')
      expect(received).toEqual(['before', 'written'])
    })
  })

  describe('when the time limit of a send ends while others are opening what it waits for', () => {
    const queueName = `${resourcePrefix}-shared-link`
    const values = ['a', 'b', 'c']
    let proxiedClient: ServiceBusClient
    let proxy: TcpProxy
    let sut: AzureServiceBusTransport

    const send = async (value: string, options?: TransportSendOptions) =>
      sut.sendToAddress(queueName, new TestCommand(value), undefined, options)

    const sendLimited = async () =>
      Promise.all(
        values.map(async () =>
          send('limited', { timeoutMs: 2_000 }).catch((e: unknown) => e)
        )
      )

    /**
     * Has sends without a time limit open what isn't open, passes nothing on until the limited ones are out of time,
     * and returns what the queue receives
     */
    const sendUnlimited = async () => {
      const sending = Promise.all(values.map(async value => send(value)))
      await elapse(4_000)
      proxy.resume()
      await sending
      return (await receiveAll(client, queueName)).map(
        message => (readBody(message) as TestCommand).value
      )
    }

    beforeEach(async () => {
      await administrationClient.createQueue(queueName)
      ;({ client: proxiedClient, proxy } = await createProxiedEmulatorClient({
        // One attempt each, so that a send fails if another one closes what it's waiting for
        retryOptions: { timeoutInMs: 8_000, maxRetries: 0 }
      }))
      sut = new AzureServiceBusTransport({ queueName }, proxiedClient)
      sut.prepare(plainDependencies())
      await sut.connect({ concurrency: 1 })
    })

    afterEach(async () => {
      await sut.dispose()
      await proxiedClient.close()
      await proxy.close()
      await administrationClient.deleteQueue(queueName)
    })

    it('should leave the link open, so the others are only sent once', async () => {
      // Connects without opening the queue's link
      await sut
        .sendToAddress(`${queueName}-missing`, new TestCommand('value'))
        .catch(() => undefined)
      proxy.stall()
      const received = sendUnlimited()
      const outcomes = await sendLimited()
      expect(await received).toEqual(values)
      expect(outcomes).toEqual(
        values.map(() => expect.any(AzureServiceBusOperationTimedOut))
      )
    })

    it('should go on opening the connection, so the others that wait for it are sent', async () => {
      proxy.stall()
      const limited = sendLimited()
      const received = await sendUnlimited()
      expect(received).toEqual(values)
      expect(await limited).toEqual(
        values.map(() => expect.any(AzureServiceBusOperationTimedOut))
      )
    })
  })

  describe('when locks are not renewed', () => {
    const queueName = `${resourcePrefix}-no-renewal`
    let redelivered: ServiceBusReceivedMessage[]
    let settleError: unknown
    let afterLostLock: string | undefined
    let afterExpiring: string | undefined

    beforeAll(async () => {
      await administrationClient.createQueue(queueName, {
        lockDuration: 'PT5S'
      })
      const ownClient = createEmulatorClient()
      const delivered = new EventEmitter()
      emitDeliveries(ownClient, delivered)
      const sut = new AzureServiceBusTransport(
        { queueName, maxAutoLockRenewalDurationInMs: 0 },
        ownClient
      )
      sut.prepare(plainDependencies())
      // It's only given another message once it has let go of the one before
      await sut.connect({ concurrency: 1 })
      await sut.start()
      const sender = client.createSender(queueName)
      const send = async (messageId: string) =>
        sender.sendMessages({
          body: Buffer.from(JSON.stringify(new TestCommand(messageId))),
          messageId
        })
      const readValue = async () => {
        const message = await sut.readNextMessage()
        await sut.deleteMessage(message!)
        return (message!.domainMessage as TestCommand).value
      }

      await send('handled too long')
      const message = await sut.readNextMessage()
      redelivered = await receiveAll(client, queueName, 20_000)
      settleError = await sut.deleteMessage(message!).catch((e: unknown) => e)
      const arrived = once(delivered, 'read too late')
      await send('read too late')
      await arrived
      // Another receiver is only given it once its lock has expired
      const other = client.createReceiver(queueName)
      const [expired] = await other.receiveMessages(1, {
        maxWaitTimeInMs: 20_000
      })
      afterLostLock = expired?.messageId as string
      await other.abandonMessage(expired)
      await other.close()
      afterExpiring = await readValue()

      await sut.stop()
      await sut.dispose()
      await ownClient.close()
      await sender.close()
      await administrationClient.deleteQueue(queueName)
    })

    it('should lose the lock of a message that takes longer to handle', () => {
      expect(redelivered.map(({ messageId }) => messageId)).toEqual([
        'handled too long'
      ])
      expect(settleError).toMatchObject({ code: 'MessageLockLost' })
    })

    it('should receive another message after one it could not settle', () => {
      expect(afterLostLock).toEqual('read too late')
    })

    it('should receive a message again if its lock expired before it was read', () => {
      expect(afterExpiring).toEqual('read too late')
    })
  })

  describe('when a message is delivered for the last time', () => {
    const queueName = `${resourcePrefix}-last-delivery`
    const maxDeliveryCount = 2
    const warnings: { warning: string; context: Record<string, unknown> }[] = []

    beforeAll(async () => {
      await administrationClient.createQueue(queueName, { maxDeliveryCount })
      const sender = client.createSender(queueName)
      const body = Buffer.from(JSON.stringify(new TestCommand('value')))
      await sender.sendMessages({ body, messageId: 'last' })
      const other = client.createReceiver(queueName)
      const [message] = await other.receiveMessages(1)
      await other.abandonMessage(message)
      await other.close()
      await sender.sendMessages({ body, messageId: 'first' })
      await sender.close()

      const logger = Mock.ofType<Logger>()
      logger
        .setup(l => l.warn(It.isAny(), It.isAny()))
        .callback((warning: string, context: Record<string, unknown>) =>
          warnings.push({ warning, context })
        )
      const sut = new AzureServiceBusTransport(
        { queueName, maxDeliveryCount },
        client
      )
      sut.prepare({
        ...plainDependencies(),
        loggerFactory: () => logger.object
      })
      await sut.connect({ concurrency: 2 })
      await sut.start()
      const received = [
        await sut.readNextMessage(),
        await sut.readNextMessage()
      ]
      for (const message of received) {
        await sut.deleteMessage(message!)
      }
      // It can't be settled twice
      const last = received.find(message => message!.id === 'last')
      await sut.deleteMessage(last!).catch(() => undefined)
      await sut.stop()
      await sut.dispose()
      await administrationClient.deleteQueue(queueName)
    })

    it('should warn about it with its delivery count, and not about others', () => {
      expect(
        warnings.filter(({ warning }) => warning.includes('last time'))
      ).toEqual([
        {
          warning: expect.any(String),
          context: { messageId: 'last', deliveryCount: 2, maxDeliveryCount }
        }
      ])
    })

    it('should log its delivery count if it can not be settled', () => {
      expect(warnings.at(-1)).toMatchObject({
        warning: 'Could not settle message',
        context: { messageId: 'last', deliveryCount: 2 }
      })
    })
  })

  describe('when a message is delivered as the transport stops', () => {
    const queueName = `${resourcePrefix}-late-delivery`
    let received: ServiceBusReceivedMessage[]

    beforeAll(async () => {
      await administrationClient.createQueue(queueName, {
        lockDuration: 'PT1M'
      })
      const ownClient = createEmulatorClient()
      const delivered = new EventEmitter()
      emitDeliveries(ownClient, delivered)
      const sut = new AzureServiceBusTransport({ queueName }, ownClient)
      sut.prepare(plainDependencies())
      await sut.connect({ concurrency: 1 })
      await sut.start()
      const stopped = new Promise<void>((resolve, reject) => {
        delivered.once('late', () => {
          sut.stop().then(resolve, reject)
        })
      })
      const sender = client.createSender(queueName)
      await sender.sendMessages({ body: 'late', messageId: 'late' })
      await sender.close()
      await stopped
      received = await receiveAll(client, queueName)
      await sut.dispose()
      await ownClient.close()
      await administrationClient.deleteQueue(queueName)
    })

    it('should abandon it, so it is delivered again before its lock expires', () => {
      expect(received.map(({ messageId }) => messageId)).toEqual(['late'])
    })
  })

  describe('when a transport that created its client is disposed', () => {
    it('should close its connection', async () => {
      const queueName = `${resourcePrefix}-own-client`
      await administrationClient.createQueue(queueName)
      const { proxy, connectionString } = await startEmulatorProxy()
      const sut = new AzureServiceBusTransport({ queueName, connectionString })
      sut.prepare(plainDependencies())
      await sut.connect({ concurrency: 1 })
      await sut.start()
      await sut.sendToAddress(queueName, new TestCommand('sent'))
      const message = await sut.readNextMessage()
      await sut.deleteMessage(message!)
      await sut.stop()
      await sut.dispose()
      await proxy.allClosed()
      await proxy.close()
      await administrationClient.deleteQueue(queueName)
    })

    it('should not connect again for what was waiting when its time to close is up', async () => {
      const queueName = `${resourcePrefix}-own-client-stalled`
      await administrationClient.createQueue(queueName)
      const { proxy, connectionString } = await startEmulatorProxy()
      const sut = new AzureServiceBusTransport({ queueName, connectionString })
      sut.prepare(plainDependencies())
      await sut.connect({ concurrency: 2 })
      await sut.start()
      await sut.sendToAddress(queueName, new TestCommand('first'))
      await sut.sendToAddress(queueName, new TestCommand('second'))
      const messages = [
        await sut.readNextMessage(),
        await sut.readNextMessage()
      ]
      proxy.stall()
      const connected = proxy.nextConnection().then(() => 'connected again')
      // The first renews its lock, and the second waits for its turn to
      const returned = messages.map(async message =>
        sut.returnMessage(message!, 0).catch((e: unknown) => e)
      )
      await elapse(500)
      await sut.dispose({ signal: AbortSignal.abort() })
      expect(await Promise.all(returned)).toEqual(
        messages.map(() => expect.any(AzureServiceBusTransportDisposed))
      )
      proxy.resume()
      expect(
        await Promise.race([connected, elapse(5_000, 'stayed closed')])
      ).toEqual('stayed closed')
      await proxy.close()
      await administrationClient.deleteQueue(queueName)
    })
  })

  describe('when a transport that was given its client is disposed, and its time to close is up', () => {
    const queueName = `${resourcePrefix}-given-client`
    let pendingError: unknown
    let laterError: unknown
    let received: string[]

    beforeAll(async () => {
      await administrationClient.createQueue(queueName)
      const { client: proxiedClient, proxy } =
        await createProxiedEmulatorClient()
      const createTransport = async () => {
        const transportOnClient = new AzureServiceBusTransport(
          { queueName },
          proxiedClient
        )
        transportOnClient.prepare(plainDependencies())
        await transportOnClient.connect({ concurrency: 1 })
        return transportOnClient
      }
      const sut = await createTransport()
      const other = await createTransport()
      const send = async (from: AzureServiceBusTransport, value: string) =>
        from.sendToAddress(queueName, new TestCommand(value))
      const errorOf = async (sending: Promise<void>) =>
        sending.catch((e: unknown) => e)

      await send(sut, 'before')
      proxy.stall()
      const pending = errorOf(send(sut, 'pending'))
      await sut.dispose({ signal: AbortSignal.abort() })
      pendingError = await pending
      laterError = await errorOf(send(sut, 'later'))
      proxy.resume()
      await send(other, 'from another transport')
      received = (await receiveAll(client, queueName)).map(
        message => (readBody(message) as TestCommand).value
      )
      await other.dispose()
      await proxiedClient.close()
      await proxy.close()
      await administrationClient.deleteQueue(queueName)
    })

    it('should reject what it was still sending', () => {
      expect(pendingError).toBeInstanceOf(AzureServiceBusTransportDisposed)
    })

    it('should reject what it is asked to send later', () => {
      expect(laterError).toBeInstanceOf(AzureServiceBusTransportDisposed)
      expect(received).not.toContain('later')
    })

    it('should leave the client open for others', () => {
      expect(received).toContain('from another transport')
    })
  })

  describe('when returning a message whose lock is gone', () => {
    const queueName = `${resourcePrefix}-lost-lock`
    let error: unknown
    let copies: ServiceBusReceivedMessage[]

    beforeAll(async () => {
      const sut = new AzureServiceBusTransport({ queueName }, client)
      await administrationClient.createQueue(queueName)
      sut.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object,
        messageSerializer: {
          serialize: (message: Message) => JSON.stringify(message),
          deserialize: (body: string) => JSON.parse(body) as Message
        }
      })
      await sut.connect({ concurrency: 1 })
      await sut.start()
      await sut.sendToAddress(queueName, new TestCommand('lost'))
      const message = await sut.readNextMessage()
      // Settling it gives up the lock, as letting it expire does
      await sut.deleteMessage(message!)
      error = await sut.returnMessage(message!, 0).catch((e: unknown) => e)
      await sut.stop()
      await sut.dispose()
      copies = await receiveAll(client, queueName)
    })

    afterAll(async () => administrationClient.deleteQueue(queueName))

    it('should throw the error from Service Bus', () => {
      expect(error).toMatchObject({ code: 'MessageLockLost' })
    })

    it('should not add a copy to the queue', () => {
      expect(copies).toHaveLength(0)
    })
  })

  describe('when sending messages it can not deliver', () => {
    const queueName = `${resourcePrefix}-undeliverable`
    const sut = new AzureServiceBusTransport(
      { queueName, deadLetterQueueName: `${queueName}-dead-letter` },
      client,
      administrationClient
    )
    let bus: BusInstance
    let tooLargeError: unknown
    let missingQueueError: unknown
    let missingTopicError: unknown

    beforeAll(async () => {
      bus = Bus.configure()
        .withMessageTypes(messageTypes)
        .withTransport(sut)
        .withLogger(() => Mock.ofType<Logger>().object)
        .asSendOnly()
        .build()
      await bus.provision()
      await bus.initialize()
      tooLargeError = await bus
        .send(new TestCommand('x'.repeat(300 * 1024)))
        .catch((error: unknown) => error)
      const attributes: MessageAttributes = {
        attributes: {},
        stickyAttributes: {}
      }
      missingQueueError = await sut
        .sendToAddress(
          `${resourcePrefix}-no-such-queue`,
          new TestCommand('reply'),
          attributes
        )
        .catch((error: unknown) => error)
      missingTopicError = await sut
        .publish(new TestSystemMessage(), attributes)
        .catch((error: unknown) => error)
    })

    afterAll(async () => {
      await bus.dispose()
      await administrationClient.deleteTopic(
        'node-ts-bus-azure-service-bus-test-command'
      )
    })

    it('should throw AzureServiceBusMessageTooLarge for a message over the size limit', () => {
      expect(tooLargeError).toBeInstanceOf(AzureServiceBusMessageTooLarge)
      expect(tooLargeError).toMatchObject({
        messageName: TestCommand.NAME
      })
    })

    it('should throw EndpointNotFound for a reply to a queue that does not exist', () => {
      expect(missingQueueError).toBeInstanceOf(EndpointNotFound)
    })

    it('should throw ResourcesNotProvisioned for a message whose topic does not exist', () => {
      expect(missingTopicError).toBeInstanceOf(ResourcesNotProvisioned)
    })
  })
})
