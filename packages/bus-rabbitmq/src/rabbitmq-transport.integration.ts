import {
  Bus,
  BusInstance,
  createMessageFailure,
  deadLetter,
  DefaultHandlerRegistry,
  DefaultMessageSerializer,
  defaultRecoverability,
  FAILURE_HEADER,
  fromFailureHeader,
  handlerFor,
  InMemoryPersistence,
  JsonSerializer,
  Logger,
  ProvisioningPlan,
  ResourcesNotProvisioned,
  retry,
  sleep,
  TransportHeaderReserved,
  TransportMessage
} from '@node-ts/bus-core'
import {
  Command,
  Message,
  MessageAttributeMap,
  MessageAttributes
} from '@node-ts/bus-messages'
import {
  messageTypes as busTestMessageTypes,
  HandleChecker,
  TestEvent,
  TestReply,
  TestReplyRequest,
  TestSystemMessage,
  transportTests
} from '@node-ts/bus-test'
import {
  ChannelModel,
  ConfirmChannel,
  connect,
  ConsumeMessage,
  Message as RabbitMqMessage
} from 'amqplib'
import { EventEmitter, once } from 'events'
import { randomUUID } from 'node:crypto'
import { It, Mock, Times } from 'typemoq'
import { RabbitMqConnectionRecoveryFailed } from './error'
import { MAX_SENT_HEADERS } from './headers-size'
import { RabbitMqTransport } from './rabbitmq-transport'
import { RabbitMqTransportConfiguration } from './rabbitmq-transport-configuration'
import {
  closeConnections,
  getQueues,
  messageTypes,
  TestCommand,
  TestRetryCommand
} from './test'

const configuration: RabbitMqTransportConfiguration = {
  queueName: '@node-ts/bus-rabbitmq-test',
  deadLetterQueueName: '@node-ts/bus-rabbitmq-test-dead-letter',
  connectionString: process.env.RABBITMQ_URL || 'amqp://guest:guest@0.0.0.0'
}

/**
 * A command whose exchange is never declared
 */
class TestUnprovisionedCommand extends Command {
  static NAME = '@node-ts/bus-rabbitmq/test-unprovisioned-command'
  $name = TestUnprovisionedCommand.NAME
  $version = 0
}

describe('RabbitMqTransport', () => {
  jest.setTimeout(30_000)

  const rabbitMqTransport = new RabbitMqTransport(configuration)
  let connection: ChannelModel
  let channel: ConfirmChannel
  const messageSerializer = new DefaultMessageSerializer(
    new JsonSerializer(),
    new DefaultHandlerRegistry(),
    { messages: {}, types: {} }
  )

  const systemMessageTopicIdentifier = TestSystemMessage.NAME
  const message = new TestSystemMessage()
  const publishSystemMessage = async (systemMessageAttribute: string) => {
    const attributes = { systemMessage: systemMessageAttribute }
    channel.publish(
      systemMessageTopicIdentifier,
      '',
      Buffer.from(JSON.stringify(message)),
      {
        messageId: randomUUID(),
        headers: {
          attributes: JSON.stringify(attributes)
        }
      }
    )
  }

  const readAllFromDeadLetterQueue = async () => {
    // Wait for message to arrive to give the handler time to fail it
    const rabbitMessage = await new Promise<ConsumeMessage>(
      (resolve, reject) => {
        const consumerTag = randomUUID()
        channel
          .consume(
            configuration.deadLetterQueueName!,
            message => {
              channel.ack(message!)
              channel.cancel(consumerTag).then(() => resolve(message!), reject)
            },
            {
              consumerTag
            }
          )
          .catch(reject)
      }
    )
    await channel.purgeQueue(configuration.deadLetterQueueName!)

    const payload = rabbitMessage.content.toString('utf8')
    const message = messageSerializer.deserialize(payload) as Message

    const attributes: MessageAttributes = {
      correlationId: rabbitMessage.properties.correlationId as string,
      messageId: rabbitMessage.properties.messageId as string,
      sentAt: rabbitMessage.properties.headers?.sentAt as string | undefined,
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
    }

    return [
      {
        message,
        attributes,
        failure: fromFailureHeader(
          rabbitMessage.properties.headers?.[FAILURE_HEADER]
        )
      }
    ]
  }

  beforeAll(async () => {
    connection = await connect(configuration.connectionString)
    // Purging a queue that doesn't exist yet (e.g. on a fresh broker in CI) makes the
    // server close the channel, so purge on a throwaway channel per queue
    for (const queueName of [
      configuration.queueName,
      configuration.deadLetterQueueName!
    ]) {
      const purgeChannel = await connection.createChannel()
      purgeChannel.on('error', () => undefined)
      try {
        await purgeChannel.purgeQueue(queueName)
        await purgeChannel.close()
      } catch {
        // Queue doesn't exist yet and the server has already closed the channel
      }
    }
    channel = await connection.createConfirmChannel()
  })

  transportTests(
    rabbitMqTransport,
    publishSystemMessage,
    systemMessageTopicIdentifier,
    readAllFromDeadLetterQueue,
    {
      // The message's other headers take about a hundred bytes
      accepted: [
        { large: 'x'.repeat(MAX_SENT_HEADERS - 200) },
        { 'a b/é': '😀', 'x\n': '\u0001' }
      ],
      refused: [{ large: 'x'.repeat(MAX_SENT_HEADERS) }]
    },
    // AMQP has no way to ask for a queue's bindings
    { checksSubscriptions: false, reportsUnreadableMessages: true }
  )

  describe('when a request on the queue has a sticky attribute too large to send', () => {
    const queueName = '@node-ts/bus-rabbitmq-sendable-test'
    const deadLetterQueueName = `${queueName}-dead-letter`
    const maxAttempts = 2
    const logger = Mock.ofType<Logger>()
    let bus: BusInstance
    let dead: ConsumeMessage
    let numScheduled = 0

    beforeAll(async () => {
      const events = new EventEmitter()
      bus = Bus.configure()
        .withAutoProvision()
        .withLogger(() => logger.object)
        .withMessageTypes(busTestMessageTypes)
        .withTransport(
          new RabbitMqTransport({
            queueName,
            deadLetterQueueName,
            connectionString: configuration.connectionString
          })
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
      const died = new Promise<ConsumeMessage>((resolve, reject) => {
        channel
          .consume(deadLetterQueueName, m => resolve(m!), { noAck: true })
          .catch(reject)
      })
      const scheduled = once(events, 'scheduled')
      await bus.publish(new TestEvent(), { deliverAfter: 500 })
      // Few enough bytes for it to be received and dead-lettered, but more than the transport sends
      channel.sendToQueue(
        queueName,
        Buffer.from(JSON.stringify(new TestReplyRequest(randomUUID()))),
        {
          messageId: randomUUID(),
          replyTo: queueName,
          headers: {
            stickyAttributes: JSON.stringify({ large: 'x'.repeat(58_000) })
          }
        }
      )
      dead = await died
      await scheduled
    })

    afterAll(async () => {
      await bus.dispose()
      await channel.deleteQueue(queueName)
      await channel.deleteQueue(deadLetterQueueName)
    })

    it('should dead-letter the request, naming the attribute', () => {
      const failure = fromFailureHeader(
        dead.properties.headers?.[FAILURE_HEADER]
      )!
      expect(failure.failedAttempts).toEqual(maxAttempts)
      expect(failure.error.name).toEqual('MessageNotSendable')
      expect(failure.error.message).toContain('its sticky attribute "large"')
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

  describe('when reading the endpoint name', () => {
    it('should be the queue name', () => {
      expect(rabbitMqTransport.endpointName).toEqual(configuration.queueName)
    })
  })

  describe('when a service replies to a request and another service handles the reply type', () => {
    const endpointConfiguration = (
      endpoint: string
    ): RabbitMqTransportConfiguration => ({
      queueName: `@node-ts/bus-rabbitmq-reply-test-${endpoint}`,
      deadLetterQueueName: `@node-ts/bus-rabbitmq-reply-test-${endpoint}-dead-letter`,
      connectionString: configuration.connectionString
    })
    const request = new TestReplyRequest(randomUUID())
    // Published, so it reaches every service subscribed to TestReply
    const publishedReply = new TestReply(randomUUID())
    const requesterReplies: TestReply[] = []
    const bystanderReplies: TestReply[] = []
    const buses: BusInstance[] = []

    beforeAll(async () => {
      const requesterReceived = new EventEmitter()
      const bystanderReceived = new EventEmitter()
      const buildBus = async (
        endpoint: string,
        configure: (
          configuration: ReturnType<typeof Bus.configure>
        ) => ReturnType<typeof Bus.configure>
      ) => {
        const bus = configure(
          Bus.configure()
            .withAutoProvision()
            .withLogger(() => Mock.ofType<Logger>().object)
            .withMessageTypes(busTestMessageTypes)
            .withTransport(
              new RabbitMqTransport(endpointConfiguration(endpoint))
            )
        ).build()
        buses.push(bus)
        await bus.initialize()
        await bus.start()
        return bus
      }

      const requester = await buildBus('requester', c =>
        c.withHandler(
          handlerFor(TestReply, reply => {
            requesterReplies.push(reply)
            requesterReceived.emit(reply.id)
          })
        )
      )
      const replier = await buildBus('replier', c =>
        c.withHandler(
          handlerFor(TestReplyRequest, async ({ id }, _attributes, ctx) =>
            ctx.reply(new TestReply(id))
          )
        )
      )
      // Subscribed to TestReply's exchange, so it would get a published reply
      await buildBus('bystander', c =>
        c.withHandler(
          handlerFor(TestReply, reply => {
            bystanderReplies.push(reply)
            bystanderReceived.emit(reply.id)
          })
        )
      )

      const replied = once(requesterReceived, request.id)
      await requester.send(request)
      await replied

      // A positive control: the bystander gets a published TestReply, so its subscription works. The reply was
      // sent first, so had it been routed to the bystander it would have arrived by now.
      const publishedReceived = once(bystanderReceived, publishedReply.id)
      await replier.publish(publishedReply)
      await publishedReceived
    })

    afterAll(async () => {
      await Promise.all(buses.map(async bus => bus.dispose()))
    })

    it('should deliver the reply to the requester', () => {
      expect(requesterReplies.filter(r => r.id === request.id)).toHaveLength(1)
    })

    it('should deliver a published reply type to the other service', () => {
      expect(bystanderReplies.map(r => r.id)).toContain(publishedReply.id)
    })

    it('should not deliver the reply to another service that handles its type', () => {
      expect(bystanderReplies.filter(r => r.id === request.id)).toHaveLength(0)
    })
  })

  describe('when a send-only transport, as a scheduler uses, sends to a return address and publishes with one', () => {
    const queueName = '@node-ts/bus-rabbitmq-reply-test-scheduled-requester'
    const direct = new TestReply(randomUUID())
    const published = new TestReply(randomUUID())
    const received = new Map<string, MessageAttributes>()
    let requester: BusInstance
    let sender: BusInstance

    beforeAll(async () => {
      const replies = new EventEmitter()
      requester = Bus.configure()
        .withAutoProvision()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withMessageTypes(busTestMessageTypes)
        .withTransport(
          new RabbitMqTransport({
            queueName,
            deadLetterQueueName: `${queueName}-dead-letter`,
            connectionString: configuration.connectionString
          })
        )
        .withHandler(
          handlerFor(TestReply, (reply, attributes) => {
            received.set(reply.id, attributes)
            replies.emit(reply.id)
          })
        )
        .build()
      await requester.initialize()
      await requester.start()

      const senderTransport = new RabbitMqTransport({
        queueName: '@node-ts/bus-rabbitmq-reply-test-scheduler',
        connectionString: configuration.connectionString
      })
      sender = Bus.configure()
        .withAutoProvision()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(senderTransport)
        .asSendOnly()
        .build()
      await sender.initialize()

      const bothReceived = Promise.all([
        once(replies, direct.id),
        once(replies, published.id)
      ])
      await senderTransport.sendToAddress(queueName, direct, {
        replyTo: 'origin-queue',
        attributes: {},
        stickyAttributes: {}
      })
      // A stored message keeps the return address of the bus that sent it, which the scheduler passes on
      await sender.publish(published, { replyTo: 'origin-queue' })
      await bothReceived
    })

    afterAll(async () => {
      await sender.dispose()
      await requester.dispose()
    })

    it('should send through the default exchange without declaring a queue of its own', () => {
      expect(received.get(direct.id)?.replyTo).toEqual('origin-queue')
    })

    it('should keep the replyTo property it is given', () => {
      expect(received.get(published.id)?.replyTo).toEqual('origin-queue')
    })
  })

  describe('with connection recovery', () => {
    const recoveryConfiguration: RabbitMqTransportConfiguration = {
      queueName: '@node-ts/bus-rabbitmq-recovery-test',
      deadLetterQueueName: '@node-ts/bus-rabbitmq-recovery-test-dead-letter',
      connectionString: configuration.connectionString,
      connectionRecovery: { initialDelay: 50, maxDelay: 500 }
    }
    const sut = new RabbitMqTransport(recoveryConfiguration)
    const handleChecker = Mock.ofType<HandleChecker>()
    const logger = Mock.ofType<Logger>()
    const handlerEvents = new EventEmitter()
    const heldValues = new Set<string>()
    let releaseHeldHandler: () => void = () => undefined
    let lastReceived: TransportMessage<RabbitMqMessage> | undefined
    let channelsClosed = 0
    let bus: BusInstance

    /**
     * Resolves once the command with the given value has been handled `count` times
     */
    const handled = (value: string, count = 1) =>
      new Promise<void>(resolve => {
        let received = 0
        const listener = (command: TestCommand) => {
          if (command.value === value && ++received === count) {
            handlerEvents.off('received', listener)
            resolve()
          }
        }
        handlerEvents.on('received', listener)
      })

    const sendAndWaitForHandling = async (value: string) => {
      const commandHandled = handled(value)
      await bus.send(new TestCommand(value))
      await commandHandled
    }

    beforeAll(async () => {
      logger
        .setup(l => l.warn('RabbitMQ channel closed, reopening'))
        .callback(() => {
          channelsClosed++
          handlerEvents.emit('channel-closed')
        })
      const purgeChannel = await connection.createChannel()
      purgeChannel.on('error', () => undefined)
      await purgeChannel
        .purgeQueue(recoveryConfiguration.queueName)
        .catch(() => undefined)

      bus = Bus.configure()
        .withAutoProvision()
        .withMessageTypes(messageTypes)
        .withTransport(sut)
        .withLogger(() => logger.object)
        .withConcurrency(2)
        .withMiddleware({
          incoming: async ({ transportMessage }, next) => {
            lastReceived = transportMessage as TransportMessage<RabbitMqMessage>
            await next()
          }
        })
        .withHandler(
          handlerFor(TestCommand, async (command, attributes) => {
            handleChecker.object.check(command, attributes)
            handlerEvents.emit('received', command)
            if (command.holdHandler && !heldValues.has(command.value)) {
              heldValues.add(command.value)
              await new Promise<void>(resolve => (releaseHeldHandler = resolve))
            }
          })
        )
        .build()
      await bus.initialize()
      await bus.start()
    })

    afterAll(async () => {
      await bus.dispose()
      await channel.deleteExchange(TestCommand.NAME)
    })

    describe('when the channel is closed by the broker', () => {
      beforeAll(async () => {
        // Acking a message twice makes the broker close the channel
        await sendAndWaitForHandling('acked-twice')
        const closed = once(handlerEvents, 'channel-closed')
        await sut.deleteMessage(lastReceived!)
        await sut.deleteMessage(lastReceived!)
        await closed
        await sendAndWaitForHandling('after-channel-closed')
      })

      it('should reopen the channel and keep handling messages', () => {
        handleChecker.verify(
          h =>
            h.check(
              It.isObjectWith<TestCommand>({ value: 'after-channel-closed' }),
              It.isAny()
            ),
          Times.once()
        )
      })

      it('should resume consuming with a single consumer', async () => {
        const { consumerCount } = await channel.checkQueue(
          recoveryConfiguration.queueName
        )
        expect(consumerCount).toEqual(1)
      })
    })

    describe('when the connection is closed by the broker', () => {
      beforeAll(async () => {
        // Deleting the queue proves the topology is declared again on reconnect
        await channel.deleteQueue(recoveryConfiguration.queueName)
        await closeConnections(recoveryConfiguration.queueName)
        await sendAndWaitForHandling('after-connection-closed')
      })

      it('should reconnect, declare the topology and keep handling messages', () => {
        handleChecker.verify(
          h =>
            h.check(
              It.isObjectWith<TestCommand>({
                value: 'after-connection-closed'
              }),
              It.isAny()
            ),
          Times.once()
        )
      })

      it('should resume consuming with a single consumer', async () => {
        const { consumerCount } = await channel.checkQueue(
          recoveryConfiguration.queueName
        )
        expect(consumerCount).toEqual(1)
      })
    })

    describe('when the connection is lost while a message is being handled', () => {
      let closedBeforeStaleAck: number
      let errors = 0

      beforeAll(async () => {
        logger
          .setup(l => l.error(It.isAny(), It.isAny()))
          .callback(() => errors++)
        const firstDelivery = handled('in-flight')
        const redelivery = handled('in-flight', 2)
        await bus.send(new TestCommand('in-flight', true))
        await firstDelivery

        await closeConnections(recoveryConfiguration.queueName)
        await redelivery
        closedBeforeStaleAck = channelsClosed

        // Completing the first handling now tries to ack on the closed channel
        releaseHeldHandler()
        await sendAndWaitForHandling('after-in-flight')
      })

      it('should redeliver the message', () => {
        handleChecker.verify(
          h =>
            h.check(
              It.isObjectWith<TestCommand>({ value: 'in-flight' }),
              It.isAny()
            ),
          Times.exactly(2)
        )
      })

      it('should not ack the stale delivery on the new channel', () => {
        // Acking an unknown delivery tag would make the broker close the new channel
        expect(channelsClosed).toEqual(closedBeforeStaleAck)
      })

      it('should not log any errors', () => {
        expect(errors).toEqual(0)
      })
    })
  })

  describe('when the broker cancels the consumer', () => {
    const consumerCancelConfiguration = (
      name: string
    ): RabbitMqTransportConfiguration => ({
      queueName: `@node-ts/bus-rabbitmq-${name}-test`,
      deadLetterQueueName: `@node-ts/bus-rabbitmq-${name}-test-dead-letter`,
      connectionString: configuration.connectionString,
      connectionRecovery: { initialDelay: 50, maxDelay: 200 }
    })

    /**
     * Builds a bus that emits the value of each command it receives, and fails a command with `holdHandler` once the
     * test releases it
     */
    const configureBus = (
      transport: RabbitMqTransport,
      logger: Logger,
      received: EventEmitter
    ) => {
      const failedValues = new Set<string>()
      return Bus.configure()
        .withMessageTypes(messageTypes)
        .withTransport(transport)
        .withLogger(() => logger)
        .withRecoverability(() => retry(1))
        .withHandler(
          handlerFor(TestCommand, async ({ value, holdHandler }) => {
            received.emit(value)
            if (holdHandler && !failedValues.has(value)) {
              failedValues.add(value)
              await once(received, 'release')
              throw new Error('Failed after the queue was deleted')
            }
          })
        )
    }

    /**
     * Declares the topology as a deploy would
     */
    const provision = async (transport: RabbitMqTransportConfiguration) => {
      const provisioner = configureBus(
        new RabbitMqTransport(transport),
        Mock.ofType<Logger>().object,
        new EventEmitter()
      ).build()
      await provisioner.provision()
      await provisioner.dispose()
    }

    describe('and the bus provisions at startup', () => {
      const { queueName, ...rest } = consumerCancelConfiguration('cancel')
      const sut = new RabbitMqTransport({ queueName, ...rest })
      const logger = Mock.ofType<Logger>()
      const received = new EventEmitter()
      let bus: BusInstance

      beforeAll(async () => {
        bus = configureBus(sut, logger.object, received)
          .withAutoProvision()
          .build()
        await bus.initialize()
        await bus.start()

        const handling = once(received, 'held')
        await bus.send(new TestCommand('held', true))
        await handling

        const restored = new Promise(resolve =>
          logger
            .setup(l => l.info('RabbitMQ consumer restored', It.isAny()))
            .callback(resolve)
        )
        await channel.deleteQueue(queueName)
        await restored
      })

      afterAll(async () => {
        await bus.dispose()
        await channel.deleteQueue(queueName)
        await channel.deleteExchange(TestCommand.NAME)
      })

      it('should warn that the consumer was cancelled', () => {
        logger.verify(
          l =>
            l.warn(
              It.is<string>(m => m.includes('cancelled the consumer')),
              It.isObjectWith({ queueName })
            ),
          Times.once()
        )
      })

      it('should retry a message that was being handled when the queue was deleted', async () => {
        const redelivered = once(received, 'held')
        received.emit('release')
        await redelivered
      })

      it('should declare the queue again and keep receiving', async () => {
        const handled = once(received, 'after-cancel')
        await bus.send(new TestCommand('after-cancel'))
        await handled
      })

      it('should resume consuming with a single consumer', async () => {
        const { consumerCount } = await channel.checkQueue(queueName)
        expect(consumerCount).toEqual(1)
      })
    })

    describe('and the bus does not provision at startup', () => {
      const { queueName, ...rest } = consumerCancelConfiguration('cancel-only')
      const sut = new RabbitMqTransport({ queueName, ...rest })
      const logger = Mock.ofType<Logger>()
      const received = new EventEmitter()
      let bus: BusInstance
      let reported: { queueName: string; error: { message: string } }

      beforeAll(async () => {
        await provision({ queueName, ...rest })
        bus = configureBus(sut, logger.object, received).build()
        await bus.initialize()
        await bus.start()

        const missingQueueReported = new Promise<typeof reported>(resolve =>
          logger
            .setup(l => l.error(It.isAny(), It.isAny()))
            .callback((_message, context) => resolve(context))
        )
        await channel.deleteQueue(queueName)
        reported = await missingQueueReported
      })

      afterAll(async () => {
        await bus.dispose()
        await channel.deleteQueue(queueName)
        await channel.deleteExchange(TestCommand.NAME)
      })

      it('should report the missing queue', () => {
        expect(reported.queueName).toEqual(queueName)
        expect(reported.error.message).toContain(queueName)
      })

      it('should not declare the queue', async () => {
        const checkChannel = await connection.createChannel()
        checkChannel.on('error', () => undefined)
        await expect(checkChannel.checkQueue(queueName)).rejects.toMatchObject({
          code: 404
        })
      })

      it('should keep sending', async () => {
        await bus.send(new TestCommand('while-missing'))
      })

      it('should resume receiving once the queue exists', async () => {
        await provision({ queueName, ...rest })
        const handled = once(received, 'after-recreated')
        await bus.send(new TestCommand('after-recreated'))
        await handled
        const { consumerCount } = await channel.checkQueue(queueName)
        expect(consumerCount).toEqual(1)
      })
    })

    describe('and the bus is restarted while the queue is missing', () => {
      const transport = consumerCancelConfiguration('restart')
      const received = new EventEmitter()
      let bus: BusInstance

      beforeAll(async () => {
        await provision(transport)
        bus = configureBus(
          new RabbitMqTransport(transport),
          Mock.ofType<Logger>().object,
          received
        ).build()
        await bus.initialize()
        await bus.start()
        await channel.deleteQueue(transport.queueName)
        await bus.stop()
        await bus.start()
      })

      afterAll(async () => {
        await bus.dispose()
        await channel.deleteQueue(transport.queueName)
        await channel.deleteExchange(TestCommand.NAME)
      })

      it('should keep sending', async () => {
        await bus.send(new TestCommand('while-missing'))
      })

      it('should receive once the queue exists', async () => {
        await provision(transport)
        const handled = once(received, 'after-restart')
        await bus.send(new TestCommand('after-restart'))
        await handled
      })
    })

    describe('and the bus is restarted while the queue is missing, without connection recovery', () => {
      const transport = {
        ...consumerCancelConfiguration('restart-only'),
        connectionRecovery: { enabled: false }
      }
      const received = new EventEmitter()
      let bus: BusInstance
      let error: unknown

      beforeAll(async () => {
        await provision(transport)
        bus = configureBus(
          new RabbitMqTransport(transport),
          Mock.ofType<Logger>().object,
          received
        ).build()
        await bus.initialize()
        await bus.start()
        await channel.deleteQueue(transport.queueName)
        await bus.stop()
        error = await bus.start().catch((e: unknown) => e)
      })

      afterAll(async () => {
        await bus.dispose()
        await channel.deleteQueue(transport.queueName)
        await channel.deleteExchange(TestCommand.NAME)
      })

      it('should fail to start, naming the missing queue', () => {
        expect(error).toBeInstanceOf(ResourcesNotProvisioned)
        expect(error).toMatchObject({
          missingResources: [`RabbitMQ queue ${transport.queueName}`]
        })
      })

      it('should keep sending', async () => {
        await bus.send(new TestCommand('while-missing'))
      })

      it('should receive once it is started again with the queue back', async () => {
        await provision(transport)
        await bus.start()
        const handled = once(received, 'after-restart')
        await bus.send(new TestCommand('after-restart'))
        await handled
      })
    })

    describe('and the transport is started again before it stops, while a message is being handled', () => {
      const transport = consumerCancelConfiguration('restart-in-flight')
      const { queueName, deadLetterQueueName } = transport
      const sut = new RabbitMqTransport(transport)
      let deadLetterCount: number

      beforeAll(async () => {
        sut.prepare({
          loggerFactory: () => Mock.ofType<Logger>().object,
          messageSerializer
        })
        await channel.assertQueue(queueName)
        await channel.assertQueue(deadLetterQueueName!)
        channel.sendToQueue(
          queueName,
          Buffer.from(JSON.stringify(new TestCommand('in-flight')))
        )
        await sut.connect({ concurrency: 1 })
        await sut.start()
        const beingHandled = await sut.readNextMessage()

        await channel.deleteQueue(queueName)
        const stopped = sut.stop()
        await sut.start()
        await stopped
        await sut.fail(
          beingHandled!,
          createMessageFailure(new Error('Failed'), {
            failedAttempts: 1,
            endpoint: queueName,
            messageId: undefined
          })
        )
        await sut.dispose()
        deadLetterCount = (await channel.checkQueue(deadLetterQueueName!))
          .messageCount
      })

      afterAll(async () => {
        await sut.dispose()
        await channel.deleteQueue(deadLetterQueueName!)
      })

      it('should still dead-letter the message', () => {
        expect(deadLetterCount).toEqual(1)
      })
    })
  })

  describe('when stopped with prefetched messages', () => {
    const stopConfiguration: RabbitMqTransportConfiguration = {
      queueName: '@node-ts/bus-rabbitmq-stop-test',
      deadLetterQueueName: '@node-ts/bus-rabbitmq-stop-test-dead-letter',
      connectionString: configuration.connectionString
    }
    const { queueName } = stopConfiguration
    const sut = new RabbitMqTransport(stopConfiguration)
    const received = new EventEmitter()
    const handledValues: string[] = []
    let wasRedelivered: boolean | undefined
    let bus: BusInstance
    let stoppedQueue: { messageCount: number; consumerCount: number }

    beforeAll(async () => {
      bus = Bus.configure()
        .withAutoProvision()
        .withMessageTypes(messageTypes)
        .withTransport(sut)
        .withLogger(() => Mock.ofType<Logger>().object)
        .withConcurrency(1)
        .withMiddleware({
          incoming: async ({ transportMessage }, next) => {
            wasRedelivered = (transportMessage.raw as ConsumeMessage).fields
              .redelivered
            await next()
          }
        })
        .withHandler(
          handlerFor(TestCommand, async ({ value, holdHandler }) => {
            handledValues.push(value)
            received.emit(value)
            if (holdHandler) {
              await once(received, 'release')
            }
          })
        )
        .build()
      await bus.initialize()
      await channel.purgeQueue(queueName)
      await bus.start()

      const handling = once(received, 'held')
      await bus.send(new TestCommand('held', true))
      await handling
      await bus.send(new TestCommand('waiting'))

      const stopped = bus.stop()
      received.emit('release')
      await stopped
      do {
        // A quorum queue counts a cancelled consumer until the broker has settled its messages
        await sleep(10)
        stoppedQueue = await channel.checkQueue(queueName)
      } while (stoppedQueue.consumerCount)
    })

    afterAll(async () => {
      await bus.dispose()
      await channel.deleteQueue(queueName)
      await channel.deleteExchange(TestCommand.NAME)
    })

    it('should cancel the consumer, and leave the waiting message on the queue', () => {
      expect(stoppedQueue.messageCount).toEqual(1)
    })

    it('should receive again once restarted, without repeating the message handled while stopping', async () => {
      const handled = once(received, 'waiting')
      await bus.start()
      await handled
      expect(handledValues).toEqual(['held', 'waiting'])
      // Settling 'held' made room for the broker to deliver 'waiting' to a consumer that wasn't cancelled
      expect(wasRedelivered).toEqual(false)
    })
  })

  describe('when the transport is stopped while a message is being handled and another is buffered', () => {
    const stopConfiguration: RabbitMqTransportConfiguration = {
      queueName: '@node-ts/bus-rabbitmq-stop-buffered-test',
      connectionString: configuration.connectionString
    }
    const { queueName } = stopConfiguration
    const sut = new RabbitMqTransport(stopConfiguration)
    let messageCountAfterStop: number
    let messageCountAfterClose: number

    beforeAll(async () => {
      const logger = Mock.ofType<Logger>()
      sut.prepare({
        loggerFactory: () => logger.object,
        messageSerializer
      })
      await channel.assertQueue(queueName)
      await channel.purgeQueue(queueName)
      const payload = Buffer.from(JSON.stringify(new TestCommand('buffered')))
      channel.sendToQueue(queueName, payload, { messageId: '1' })
      channel.sendToQueue(queueName, payload, { messageId: '2' })
      await channel.waitForConfirms()

      await sut.connect({ concurrency: 2 })
      await sut.start()
      const beingHandled = await sut.readNextMessage()
      const messageCount = async () =>
        (await channel.checkQueue(queueName)).messageCount
      // Both were delivered. The broker confirms the cancel after them, so stop() finds the second in the buffer.
      while (await messageCount()) {
        await sleep(10)
      }

      await sut.stop()
      // The nack has no reply
      while (!(await messageCount())) {
        await sleep(10)
      }
      messageCountAfterStop = await messageCount()

      await sut.deleteMessage(beingHandled!)
      await sut.dispose()
      messageCountAfterClose = (await channel.checkQueue(queueName))
        .messageCount
    })

    afterAll(async () => {
      await channel.deleteQueue(queueName)
    })

    it('should return the buffered message to the queue straight away', () => {
      expect(messageCountAfterStop).toEqual(1)
    })

    it('should still settle the message being handled', () => {
      expect(messageCountAfterClose).toEqual(1)
    })
  })

  describe('when the channel is lost while a message is buffered', () => {
    const lostConfiguration: RabbitMqTransportConfiguration = {
      queueName: '@node-ts/bus-rabbitmq-lost-buffered-test',
      connectionString: configuration.connectionString,
      connectionRecovery: { initialDelay: 50, maxDelay: 500 }
    }
    const { queueName } = lostConfiguration
    const sut = new RabbitMqTransport(lostConfiguration)
    let next: TransportMessage<RabbitMqMessage>
    let messageCountAfterClose: number

    beforeAll(async () => {
      const events = new EventEmitter()
      const logger = Mock.ofType<Logger>()
      logger
        .setup(l => l.info('RabbitMQ consumer restored', It.isAny()))
        .callback(() => events.emit('restored'))
      sut.prepare({
        loggerFactory: () => logger.object,
        messageSerializer
      })
      await channel.assertQueue(queueName)
      await channel.purgeQueue(queueName)
      const payload = Buffer.from(JSON.stringify(new TestCommand('buffered')))
      channel.sendToQueue(queueName, payload, { messageId: '1' })
      channel.sendToQueue(queueName, payload, { messageId: '2' })
      await channel.waitForConfirms()

      await sut.connect({ concurrency: 2 })
      await sut.start()
      const first = await sut.readNextMessage()
      while ((await channel.checkQueue(queueName)).messageCount) {
        await sleep(10)
      }
      // Acking a message twice makes the broker close the channel, after it has delivered the second message on it
      const restored = once(events, 'restored')
      await sut.deleteMessage(first!)
      await sut.deleteMessage(first!)
      await restored

      next = (await sut.readNextMessage())!
      await sut.deleteMessage(next)
      await sut.dispose()
      messageCountAfterClose = (await channel.checkQueue(queueName))
        .messageCount
    })

    afterAll(async () => {
      await channel.deleteQueue(queueName)
    })

    it('should only return the message once the broker has delivered it again', () => {
      expect(next.id).toEqual('2')
      expect(next.abandonedDeliveries).toEqual(1)
    })

    it('should be able to settle it', () => {
      expect(messageCountAfterClose).toEqual(0)
    })
  })

  describe('with a message that cannot be parsed', () => {
    const poisonConfiguration: RabbitMqTransportConfiguration = {
      queueName: '@node-ts/bus-rabbitmq-poison-test',
      deadLetterQueueName: '@node-ts/bus-rabbitmq-poison-test-dead-letter',
      connectionString: configuration.connectionString
    }
    const sut = new RabbitMqTransport(poisonConfiguration)
    const handlerEvents = new EventEmitter()
    const poisonPayload = '{not json'
    let handledAfterPoison: TestCommand
    let deadLetter: ConsumeMessage
    let bus: BusInstance

    /**
     * Resolves with the next message on the dead letter queue once it arrives. The transport
     * dead-letters on its own connection, so a single read of the queue can come before it's routed.
     */
    const nextDeadLetter = () =>
      new Promise<ConsumeMessage>((resolve, reject) => {
        const consumerTag = randomUUID()
        channel
          .consume(
            poisonConfiguration.deadLetterQueueName!,
            message => {
              channel.ack(message!)
              channel.cancel(consumerTag).then(() => resolve(message!), reject)
            },
            { consumerTag }
          )
          .catch(reject)
      })

    beforeAll(async () => {
      for (const queueName of [
        poisonConfiguration.queueName,
        poisonConfiguration.deadLetterQueueName!
      ]) {
        const purgeChannel = await connection.createChannel()
        purgeChannel.on('error', () => undefined)
        await purgeChannel.purgeQueue(queueName).catch(() => undefined)
      }

      // A concurrency of 1 gives a prefetch of 1, so an unsettled poison message would block every message after it
      bus = Bus.configure()
        .withAutoProvision()
        .withMessageTypes(messageTypes)
        .withTransport(sut)
        .withLogger(() => Mock.ofType<Logger>().object)
        .withHandler(
          handlerFor(TestCommand, command => {
            handlerEvents.emit('received', command)
          })
        )
        .build()
      await bus.initialize()
      await bus.start()

      channel.sendToQueue(
        poisonConfiguration.queueName,
        Buffer.from(poisonPayload),
        { messageId: randomUUID() }
      )
      const handled = new Promise<TestCommand>(resolve =>
        handlerEvents.once('received', resolve)
      )
      // The follow-up is sent on the bus' connection, so the broker may deliver it before the
      // poison message, and handling it says nothing about whether the poison was dead-lettered
      await bus.send(new TestCommand('after-poison'))
      ;[handledAfterPoison, deadLetter] = await Promise.all([
        handled,
        nextDeadLetter()
      ])
    })

    afterAll(async () => {
      await bus.dispose()
    })

    it('should keep handling the messages after it', () => {
      expect(handledAfterPoison.value).toEqual('after-poison')
    })

    it('should send it to the dead letter queue unchanged', () => {
      expect(deadLetter.content.toString()).toEqual(poisonPayload)
    })

    it('should add the parse error to the failure metadata', () => {
      expect(
        fromFailureHeader(deadLetter.properties.headers?.[FAILURE_HEADER])
      ).toMatchObject({
        error: { name: 'ReceivedMessageInvalid' },
        failedAttempts: 1,
        endpoint: poisonConfiguration.queueName
      })
    })

    it('should remove it from the service queue', async () => {
      const { messageCount } = await channel.checkQueue(
        poisonConfiguration.queueName
      )
      expect(messageCount).toEqual(0)
    })
  })

  describe('with a recoverability policy', () => {
    const MAX_ATTEMPTS = 3
    const retryConfiguration: RabbitMqTransportConfiguration = {
      queueName: '@node-ts/bus-rabbitmq-retry-test',
      deadLetterQueueName: '@node-ts/bus-rabbitmq-retry-test-dead-letter',
      connectionString: configuration.connectionString
    }
    const sut = new RabbitMqTransport(retryConfiguration)
    const handlerEvents = new EventEmitter()
    /**
     * When each command was handled, by value
     */
    const handlings = new Map<string, number[]>()
    /**
     * The AMQP headers of each delivery, by command value
     */
    const deliveryHeaders = new Map<string, Record<string, unknown>[]>()
    /**
     * The failed attempts the policy was called with
     */
    let retryAttempts: number[] = []
    /**
     * The delays the policy retries with, in the order it's called
     */
    let retryDelays: number[] = []
    let bus: BusInstance

    /**
     * Resolves once the command with the given value has been handled `count` times
     */
    const handled = (value: string, count: number) =>
      new Promise<void>(resolve => {
        const listener = (command: TestRetryCommand) => {
          if (
            command.value === value &&
            handlings.get(value)!.length === count
          ) {
            handlerEvents.off('received', listener)
            resolve()
          }
        }
        handlerEvents.on('received', listener)
      })

    /**
     * Resolves once a new command has been through the retry queue with the shortest delay. Those that were put there
     * before it are handled first.
     */
    const makeRoundTrip = async (value: string) => {
      const retried = handled(value, 2)
      await bus.send(new TestRetryCommand(value, 1))
      await retried
    }

    const readFromDeadLetterQueue = async () => {
      const deadLetterChannel = await connection.createChannel()
      const rabbitMessage = await new Promise<ConsumeMessage>(
        (resolve, reject) => {
          deadLetterChannel
            .consume(retryConfiguration.deadLetterQueueName!, message => {
              deadLetterChannel.ack(message!)
              resolve(message!)
            })
            .catch(reject)
        }
      )
      await deadLetterChannel.close()
      return {
        command: JSON.parse(
          rabbitMessage.content.toString()
        ) as TestRetryCommand,
        headers: rabbitMessage.properties.headers ?? {}
      }
    }

    beforeAll(async () => {
      for (const queueName of [
        retryConfiguration.queueName,
        retryConfiguration.deadLetterQueueName!
      ]) {
        const purgeChannel = await connection.createChannel()
        purgeChannel.on('error', () => undefined)
        await purgeChannel.purgeQueue(queueName).catch(() => undefined)
      }

      bus = Bus.configure()
        .withAutoProvision()
        .withMessageTypes(messageTypes)
        .withTransport(sut)
        .withLogger(() => Mock.ofType<Logger>().object)
        .withConcurrency(2)
        .withRecoverability(({ failedAttempts }) => {
          retryAttempts.push(failedAttempts)
          return failedAttempts >= MAX_ATTEMPTS
            ? deadLetter()
            : retry(retryDelays.shift() ?? 0)
        })
        .withHandler(
          handlerFor(TestRetryCommand, async (command, _attributes, ctx) => {
            const times = handlings.get(command.value) ?? []
            times.push(Date.now())
            handlings.set(command.value, times)
            const raw = bus.getHandlingContext()!.raw as ConsumeMessage
            deliveryHeaders.set(command.value, [
              ...(deliveryHeaders.get(command.value) ?? []),
              { ...raw.properties.headers }
            ])
            handlerEvents.emit('received', command)
            if (command.value === 'fail-then-throw') {
              await ctx.failMessage()
              throw new Error('Thrown after failMessage')
            }
            if (command.value === 'return-then-throw' && times.length === 1) {
              await ctx.returnMessage()
              throw new Error('Thrown after returnMessage')
            }
            if (times.length <= command.failures) {
              throw new Error('Test handler failure')
            }
          })
        )
        .build()
      await bus.initialize()
      await bus.start()
    })

    afterAll(async () => {
      await bus.dispose()
      await channel.deleteExchange(TestRetryCommand.NAME)
    })

    describe('when a message fails', () => {
      const retryDelay = 1000

      beforeAll(async () => {
        retryAttempts = []
        retryDelays = [retryDelay]
        const retried = handled('backoff', 2)
        await bus.send(new TestRetryCommand('backoff', 1))
        await retried
      })

      it('should wait for the retry delay before redelivering it', () => {
        const [firstHandled, secondHandled] = handlings.get('backoff')!
        expect(secondHandled - firstHandled).toBeGreaterThanOrEqual(retryDelay)
      })

      it('should pass the number of failed attempts to the policy', () => {
        expect(retryAttempts).toEqual([1])
      })

      it('should declare the retry queues as durable', async () => {
        const retryQueues = await getQueues(
          `${retryConfiguration.queueName}-retry`
        )
        expect(retryQueues.length).toBeGreaterThan(0)
        retryQueues.forEach(queue => expect(queue.durable).toEqual(true))
      })
    })

    describe('when a message with a long delay fails before one with a short delay', () => {
      const longDelay = 3000
      const shortDelay = 100

      beforeAll(async () => {
        retryDelays = [longDelay, shortDelay]
        // Listens before sending, since a message can be handled before its send is confirmed
        const slowHandled = handled('slow', 1)
        const slowRetried = handled('slow', 2)
        const fastHandled = handled('fast', 1)
        const fastRetried = handled('fast', 2)

        await bus.send(new TestRetryCommand('slow', 1))
        await slowHandled
        await bus.send(new TestRetryCommand('fast', 1))
        await fastHandled
        await fastRetried
        await slowRetried
      })

      it('should not hold the short delay back behind the long one', () => {
        const [fastFirst, fastSecond] = handlings.get('fast')!
        const [, slowSecond] = handlings.get('slow')!
        expect(fastSecond).toBeLessThan(slowSecond)
        expect(fastSecond - fastFirst).toBeLessThan(longDelay / 2)
      })
    })

    describe('when a message keeps failing', () => {
      let deadLetter: TestRetryCommand
      let deadLetterHeaders: Record<string, unknown>

      beforeAll(async () => {
        retryAttempts = []
        retryDelays = [10, 10, 10]
        await bus.send(new TestRetryCommand('poisoned', 100))
        ;({ command: deadLetter, headers: deadLetterHeaders } =
          await readFromDeadLetterQueue())
      })

      it('should leave the attempt count off the dead-lettered message, so it can be replayed', () => {
        expect(deadLetterHeaders).not.toHaveProperty('failedAttempts')
        expect(
          fromFailureHeader(deadLetterHeaders[FAILURE_HEADER])
        ).toMatchObject({ failedAttempts: MAX_ATTEMPTS })
      })

      it('should retry until the policy dead-letters it', () => {
        expect(deadLetter.value).toEqual('poisoned')
        expect(handlings.get('poisoned')).toHaveLength(MAX_ATTEMPTS)
      })

      it('should count each failed attempt', () => {
        expect(retryAttempts).toEqual([1, 2, 3])
      })
    })

    describe('when a handler fails a message and then throws', () => {
      let deadLetter: TestRetryCommand
      let deadLetterQueueDepth: number

      beforeAll(async () => {
        retryDelays = []
        await bus.send(new TestRetryCommand('fail-then-throw', 0))
        ;({ command: deadLetter } = await readFromDeadLetterQueue())
        // By then a retry would have come back too, if it had been returned as well
        await makeRoundTrip('after-fail-then-throw')
        ;({ messageCount: deadLetterQueueDepth } = await channel.checkQueue(
          retryConfiguration.deadLetterQueueName!
        ))
      })

      it('should dead-letter it once', () => {
        expect(deadLetter.value).toEqual('fail-then-throw')
        expect(deadLetterQueueDepth).toEqual(0)
      })

      it('should not retry it', () => {
        expect(handlings.get('fail-then-throw')).toHaveLength(1)
      })
    })

    describe('when a handler returns a message and then throws', () => {
      beforeAll(async () => {
        retryDelays = []
        const retried = handled('return-then-throw', 2)
        await bus.send(new TestRetryCommand('return-then-throw', 0))
        await retried
        // By then a second copy would have arrived too, if it had been returned twice
        await makeRoundTrip('after-return-then-throw')
      })

      it('should return it once', () => {
        expect(handlings.get('return-then-throw')).toHaveLength(2)
      })
    })

    describe('when a replayed dead letter fails again', () => {
      beforeAll(async () => {
        const retried = handled('replayed', 2)
        // As a shovel would move it back from the dead letter queue, with the failure metadata of its last failure
        channel.publish(
          TestRetryCommand.NAME,
          '',
          Buffer.from(JSON.stringify(new TestRetryCommand('replayed', 1))),
          {
            messageId: randomUUID(),
            headers: { [FAILURE_HEADER]: '{"failedAttempts":10}' }
          }
        )
        await retried
      })

      it('should not carry the stale failure metadata on the retry', () => {
        const [firstDelivery, retry] = deliveryHeaders.get('replayed')!
        expect(firstDelivery).toHaveProperty(FAILURE_HEADER)
        expect(retry).not.toHaveProperty(FAILURE_HEADER)
      })
    })
  })

  describe('with outgoing middleware that sets headers', () => {
    const headersConfiguration: RabbitMqTransportConfiguration = {
      queueName: '@node-ts/bus-rabbitmq-headers-test',
      deadLetterQueueName: '@node-ts/bus-rabbitmq-headers-test-dead-letter',
      connectionString: configuration.connectionString
    }
    const sut = new RabbitMqTransport(headersConfiguration)
    const handlerEvents = new EventEmitter()
    /**
     * The AMQP headers of each delivery of the command, in the order they were received
     */
    const receivedHeaders: Record<string, unknown>[] = []
    let deadLetterHeaders: Record<string, unknown>
    let bus: BusInstance
    let reservedHeaderError: unknown

    const readFromDeadLetterQueue = async () => {
      const deadLetterChannel = await connection.createChannel()
      const rabbitMessage = await new Promise<ConsumeMessage>(
        (resolve, reject) => {
          deadLetterChannel
            .consume(headersConfiguration.deadLetterQueueName!, message => {
              deadLetterChannel.ack(message!)
              resolve(message!)
            })
            .catch(reject)
        }
      )
      await deadLetterChannel.close()
      return rabbitMessage
    }

    beforeAll(async () => {
      for (const queueName of [
        headersConfiguration.queueName,
        headersConfiguration.deadLetterQueueName!
      ]) {
        const purgeChannel = await connection.createChannel()
        purgeChannel.on('error', () => undefined)
        await purgeChannel.purgeQueue(queueName).catch(() => undefined)
      }

      let attempts = 0
      bus = Bus.configure()
        .withAutoProvision()
        .withMessageTypes(messageTypes)
        .withTransport(sut)
        .withLogger(() => Mock.ofType<Logger>().object)
        .withRecoverability(() => retry(0))
        .withMiddleware({
          outgoing: async (context, next) => {
            const command = context.message as TestRetryCommand
            if (command.value === 'reserved') {
              context.headers.failedAttempts = 5
            } else {
              context.headers['x-tenant'] = 'acme'
              context.headers['x-priority'] = 3
              context.headers['x-urgent'] = true
            }
            await next()
          },
          incoming: async (context, next) => {
            const raw = context.transportMessage.raw as ConsumeMessage
            if ((context.message as TestRetryCommand).value === 'headers') {
              receivedHeaders.push({ ...raw.properties.headers })
            }
            await next()
          }
        })
        .withHandler(
          handlerFor(TestRetryCommand, async (command, _attributes, ctx) => {
            if (command.value === 'dead-letter') {
              await ctx.failMessage()
              return
            }
            handlerEvents.emit('received')
            if (++attempts === 1) {
              throw new Error(
                'Fail the first attempt so the message is retried'
              )
            }
          })
        )
        .build()
      await bus.initialize()
      await bus.start()

      reservedHeaderError = await bus
        .send(new TestRetryCommand('reserved', 0))
        .catch(error => error)

      const retried = new Promise<void>(resolve => {
        let received = 0
        handlerEvents.on('received', () => {
          if (++received === 2) {
            resolve()
          }
        })
      })
      await bus.send(new TestRetryCommand('headers', 1))
      await retried

      const deadLettered = readFromDeadLetterQueue()
      await bus.send(new TestRetryCommand('dead-letter', 0))
      deadLetterHeaders = (await deadLettered).properties.headers ?? {}
    })

    afterAll(async () => {
      await bus.dispose()
      await channel.deleteExchange(TestRetryCommand.NAME)
    })

    it('should write the headers as AMQP headers', () => {
      expect(receivedHeaders[0]).toMatchObject({
        'x-tenant': 'acme',
        'x-priority': 3,
        'x-urgent': true
      })
    })

    it('should keep the headers when the message is retried', () => {
      expect(receivedHeaders).toHaveLength(2)
      expect(receivedHeaders[1]).toMatchObject({
        'x-tenant': 'acme',
        'x-priority': 3,
        'x-urgent': true,
        failedAttempts: 1
      })
    })

    it('should keep the headers when the message is failed to the dead letter queue', () => {
      expect(deadLetterHeaders).toMatchObject({
        'x-tenant': 'acme',
        'x-priority': 3,
        'x-urgent': true
      })
    })

    it('should add the failure metadata to the dead-lettered message', () => {
      expect(
        fromFailureHeader(deadLetterHeaders[FAILURE_HEADER])
      ).toMatchObject({
        error: { name: 'FailMessageRequested' },
        failedAttempts: 1,
        endpoint: headersConfiguration.queueName
      })
    })

    it('should throw TransportHeaderReserved for a header the transport writes itself', () => {
      expect(reservedHeaderError).toBeInstanceOf(TransportHeaderReserved)
      expect(reservedHeaderError).toMatchObject({
        headerName: 'failedAttempts',
        transportName: 'RabbitMqTransport'
      })
    })
  })

  describe('without connection recovery', () => {
    const noRecoveryConfiguration: RabbitMqTransportConfiguration = {
      queueName: '@node-ts/bus-rabbitmq-no-recovery-test',
      deadLetterQueueName: '@node-ts/bus-rabbitmq-no-recovery-test-dead-letter',
      connectionString: configuration.connectionString,
      connectionRecovery: { enabled: false }
    }
    const sut = new RabbitMqTransport(noRecoveryConfiguration)
    const events = new EventEmitter()
    const logger = Mock.ofType<Logger>()
    let bus: BusInstance

    beforeAll(async () => {
      logger
        .setup(l =>
          l.error(
            It.is<string>(m => m.startsWith('Unable to recover')),
            It.isAny()
          )
        )
        .callback(() => events.emit('gave-up'))
      bus = Bus.configure()
        .withAutoProvision()
        .withTransport(sut)
        .withLogger(() => logger.object)
        .asSendOnly()
        .build()
      await bus.initialize()
    })

    afterAll(async () => {
      await bus.dispose()
    })

    describe('when the connection is closed by the broker', () => {
      beforeAll(async () => {
        const gaveUp = once(events, 'gave-up')
        await closeConnections(noRecoveryConfiguration.queueName)
        await gaveUp
      })

      it('should throw when sending', async () => {
        await expect(bus.send(new TestCommand('no-recovery'))).rejects.toThrow(
          RabbitMqConnectionRecoveryFailed
        )
      })
    })
  })

  describe('when a bus initializes before its resources are provisioned', () => {
    const unprovisionedConfiguration: RabbitMqTransportConfiguration = {
      queueName: `@node-ts/bus-rabbitmq-unprovisioned-${randomUUID()}`,
      connectionString: configuration.connectionString
    }
    let bus: BusInstance
    let error: unknown
    let queueDeclared: boolean

    beforeAll(async () => {
      bus = Bus.configure()
        .withMessageTypes(messageTypes)
        .withTransport(new RabbitMqTransport(unprovisionedConfiguration))
        .withLogger(() => Mock.ofType<Logger>().object)
        .withHandler(handlerFor(TestCommand, () => undefined))
        .build()
      error = await bus.initialize().catch((e: unknown) => e)
      const checkChannel = await connection.createChannel()
      checkChannel.on('error', () => undefined)
      queueDeclared = await checkChannel
        .checkQueue(unprovisionedConfiguration.queueName)
        .then(() => true)
        .catch(() => false)
      await checkChannel.close().catch(() => undefined)
    })

    afterAll(async () => bus.dispose())

    it('should fail with ResourcesNotProvisioned, naming the missing queue', () => {
      expect(error).toBeInstanceOf(ResourcesNotProvisioned)
      expect((error as ResourcesNotProvisioned).missingResources).toContain(
        `RabbitMQ queue ${unprovisionedConfiguration.queueName}`
      )
    })

    it('should not declare the queue', () => {
      expect(queueDeclared).toEqual(false)
    })
  })

  describe('when a send-only bus that did not provision sends a message without an exchange', () => {
    const sut = new RabbitMqTransport({
      queueName: '',
      connectionString: configuration.connectionString
    })
    let bus: BusInstance
    let error: unknown

    beforeAll(async () => {
      bus = Bus.configure()
        .withTransport(sut)
        .withLogger(() => Mock.ofType<Logger>().object)
        .asSendOnly()
        .build()
      await bus.initialize()
      await channel.assertExchange(TestCommand.NAME, 'fanout', {
        durable: true
      })
      error = await bus
        .send(new TestUnprovisionedCommand())
        .catch((e: unknown) => e)
    })

    afterAll(async () => {
      await bus.dispose()
      await channel.deleteExchange(TestCommand.NAME)
    })

    it('should throw ResourcesNotProvisioned naming the exchange', () => {
      expect(error).toBeInstanceOf(ResourcesNotProvisioned)
      expect((error as ResourcesNotProvisioned).missingResources).toEqual([
        `RabbitMQ exchange ${TestUnprovisionedCommand.NAME}`
      ])
    })

    it('should keep sending to exchanges that exist', async () => {
      await expect(
        bus.send(new TestCommand('provisioned'))
      ).resolves.toBeUndefined()
    })
  })

  describe('when the topology is declared from the plan by other tooling', () => {
    const planConfiguration: RabbitMqTransportConfiguration = {
      queueName: `@node-ts/bus-rabbitmq-planned-${randomUUID()}`,
      deadLetterQueueName: `@node-ts/bus-rabbitmq-planned-dead-letter-${randomUUID()}`,
      connectionString: configuration.connectionString
    }
    const configureBus = () =>
      Bus.configure()
        .withMessageTypes(messageTypes)
        .withTransport(new RabbitMqTransport(planConfiguration))
        .withLogger(() => Mock.ofType<Logger>().object)
        .withRecoverability(() => retry(10))
    let plan: ProvisioningPlan
    let bus: BusInstance
    const attempts: string[] = []
    let autoProvisionError: unknown

    beforeAll(async () => {
      const handled = new EventEmitter()
      const handler = handlerFor(TestRetryCommand, async command => {
        attempts.push(command.value)
        if (attempts.length <= command.failures) {
          throw new Error('Fails until retried')
        }
        handled.emit('handled')
      })

      const planningBus = configureBus().withHandler(handler).build()
      ;[plan] = await planningBus.provision({ dryRun: true })
      await planningBus.dispose()

      // Declare everything as infrastructure-as-code would, from the plan alone
      const declareChannel = await connection.createChannel()
      for (const { type, name, properties } of plan.resources) {
        if (type === 'rabbitmq-exchange') {
          await declareChannel.assertExchange(
            name,
            properties!.type as string,
            { durable: properties!.durable as boolean }
          )
        } else if (type === 'rabbitmq-queue') {
          await declareChannel.assertQueue(name, {
            durable: properties!.durable as boolean,
            arguments: properties!.arguments as Record<string, unknown>
          })
        } else if (type === 'rabbitmq-binding') {
          await declareChannel.bindQueue(
            properties!.queue as string,
            properties!.exchange as string,
            properties!.routingKey as string
          )
        }
      }
      await declareChannel.close()

      bus = configureBus().withHandler(handler).build()
      await bus.initialize()
      await bus.start()
      const retried = once(handled, 'handled')
      await bus.send(new TestRetryCommand(randomUUID(), 1))
      await retried

      // Provisioning at startup declares the same queues, so the broker accepts it
      const autoProvisionedBus = configureBus()
        .withHandler(handler)
        .withAutoProvision()
        .build()
      autoProvisionError = await autoProvisionedBus
        .initialize()
        .then(() => undefined)
        .catch((e: unknown) => e)
      await autoProvisionedBus.dispose()
    })

    afterAll(async () => {
      await bus.dispose()
      const cleanupChannel = await connection.createChannel()
      for (const { type, name } of plan.resources) {
        if (type === 'rabbitmq-queue') {
          await cleanupChannel.deleteQueue(name)
        }
      }
      await cleanupChannel.deleteExchange(planConfiguration.queueName)
      await cleanupChannel.deleteExchange(
        `${planConfiguration.queueName}-retry`
      )
      await cleanupChannel.close()
    })

    it('should retry a failed message through the planned retry queues', () => {
      expect(attempts).toHaveLength(2)
    })

    it('should let a bus that provisions at startup declare the same queues', () => {
      expect(autoProvisionError).toBeUndefined()
    })
  })

  afterAll(async () => {
    await channel.deleteExchange(systemMessageTopicIdentifier)
    await channel.close()
    await connection.close()
  })
})
