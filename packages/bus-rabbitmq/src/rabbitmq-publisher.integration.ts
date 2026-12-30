import {
  Bus,
  BusConfiguration,
  BusInstance,
  deadLetter,
  EndpointNotFound,
  FAILURE_HEADER,
  fromFailureHeader,
  handlerFor,
  InMemoryPersistence,
  InvalidOperation,
  MessageFailure,
  MessageNotSendable,
  ResourcesNotProvisioned,
  retry,
  SendTimedOutAtShutdown,
  sleep
} from '@node-ts/bus-core'
import { Command, Event, MessageAttributes } from '@node-ts/bus-messages'
import { ChannelModel, ConfirmChannel, connect, ConsumeMessage } from 'amqplib'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import {
  RabbitMqConnectionRecoveryFailed,
  RabbitMqMessageNotConfirmed,
  RabbitMqNotConfirmedReason,
  RabbitMqTopologyRefused
} from './error'
import { MAX_HEADERS, MAX_SENT_HEADERS, sizeOfHeaders } from './headers-size'
import { withLimits } from './rabbitmq-limits'
import { RabbitMqTransport } from './rabbitmq-transport'
import { RabbitMqTransportConfiguration } from './rabbitmq-transport-configuration'
import {
  EventLogger,
  getQueues,
  messageTypes,
  REPLIES,
  TcpProxy,
  TestFinishJob,
  TestJob,
  testJobWorkflow,
  TestTask
} from './test'

jest.setTimeout(30_000)

const connectionString =
  process.env.RABBITMQ_URL || 'amqp://guest:guest@0.0.0.0'
const queueName = '@node-ts/bus-rabbitmq-publisher-test'
const deadLetterQueueName = `${queueName}-dead-letter`
const sinkQueueName = `${queueName}-sink`

/**
 * A command whose exchange isn't in the message types, so nothing declares it before it's first sent
 */
class TestUnlistedCommand extends Command {
  static NAME = '@node-ts/bus-rabbitmq/test-unlisted-command'
  $name = TestUnlistedCommand.NAME
  $version = 0
}

class TestUnsubscribedEvent extends Event {
  static NAME = '@node-ts/bus-rabbitmq/test-unsubscribed-event'
  $name = TestUnsubscribedEvent.NAME
  $version = 0
}

const deferred = () => {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>(r => (resolve = r))
  return { promise, resolve }
}

const attributesOf = (size: number): MessageAttributes => ({
  attributes: { large: 'x'.repeat(size) },
  stickyAttributes: {}
})

/**
 * How long the bus waits when it stops in tests of what it waits for, since a busy broker can take longer than the short
 * limit of the others
 */
const SLOW_BROKER_STOP_TIMEOUT_MS = 10_000

const WAITING = 'The bus is stopping, but RabbitMQ has not confirmed'

const isPending = async (promise: Promise<unknown>): Promise<boolean> => {
  const pending = Symbol('pending')
  const result = await Promise.race([
    promise.catch(() => undefined),
    new Promise(resolve => setImmediate(() => resolve(pending)))
  ])
  return result === pending
}

describe('RabbitMqPublisher', () => {
  let connection: ChannelModel
  let channel: ConfirmChannel
  let proxy: TcpProxy
  let sut: RabbitMqTransport
  let bus: BusInstance
  let logger: EventLogger
  const buses: BusInstance[] = []

  /**
   * The tasks that reached the sink queue
   */
  let tasks: ConsumeMessage[]
  const taskEvents = new EventEmitter()

  const valuesOf = (messages: ConsumeMessage[]) =>
    messages.map(
      ({ content }) =>
        (JSON.parse(content.toString()) as { value: string }).value
    )

  /**
   * Resolves once every task with one of the values has reached the sink queue
   */
  const tasksReceived = async (...values: string[]) => {
    while (!values.every(value => valuesOf(tasks).includes(value))) {
      await once(taskEvents, 'received')
    }
  }

  const range = (prefix: string, length: number) =>
    Array.from({ length }, (_, i) => `${prefix}-${i}`)

  /**
   * How long the bus waits when it stops, which is 5 s by default
   */
  const stopTimeoutMs = 200

  const buildBus = (
    configuration: Partial<RabbitMqTransportConfiguration> = {},
    configure: (c: BusConfiguration) => BusConfiguration = c => c,
    timeoutMs = stopTimeoutMs
  ) => {
    const transport = new RabbitMqTransport(
      withLimits(
        {
          queueName,
          deadLetterQueueName,
          connectionString: proxy.connectionString,
          connectionRecovery: { initialDelay: 20, maxDelay: 100, jitter: 0 },
          ...configuration
        },
        { stopTimeoutMs: timeoutMs }
      )
    )
    const instance = configure(
      Bus.configure()
        .withMessageTypes(messageTypes)
        .withTransport(transport)
        .withLogger(() => logger)
    ).build()
    buses.push(instance)
    return { transport, instance }
  }

  /**
   * Starts the bus under test, connected through the proxy, and sends a first task so its channel is open and the
   * exchange of `TestTask` is checked
   */
  const startBus = async (
    configure?: (c: BusConfiguration) => BusConfiguration,
    configuration?: Partial<RabbitMqTransportConfiguration>,
    timeoutMs?: number
  ) => {
    ;({ transport: sut, instance: bus } = buildBus(
      configuration,
      configure,
      timeoutMs
    ))
    await bus.initialize()
    if (bus.canStart) {
      await bus.start()
    }
    await bus.send(new TestTask('first'))
  }

  const handleNothing = handlerFor(TestJob, () => undefined)

  /**
   * Puts a message on the service queue, as another client or an earlier version could
   */
  const enqueue = (
    message: Command,
    headers: Record<string, unknown> = {},
    messageId: string = randomUUID()
  ) =>
    channel.sendToQueue(queueName, Buffer.from(JSON.stringify(message)), {
      messageId,
      persistent: true,
      headers
    })

  const nextMessage = async (queue: string): Promise<ConsumeMessage> => {
    const consumer = await connection.createChannel()
    const message = await new Promise<ConsumeMessage>((resolve, reject) => {
      consumer
        .consume(queue, received => resolve(received!), { noAck: true })
        .catch(reject)
    })
    await consumer.close()
    return message
  }

  const failureOf = (message: ConsumeMessage): MessageFailure | undefined =>
    fromFailureHeader(message.properties.headers?.[FAILURE_HEADER])

  const provision = async () => {
    const { instance } = buildBus({ connectionString }, c =>
      c
        .withHandler(handleNothing)
        .withHandler(handlerFor(TestFinishJob, () => undefined))
    )
    await instance.provision()
  }

  beforeAll(async () => {
    connection = await connect(connectionString)
    channel = await connection.createConfirmChannel()
    proxy = new TcpProxy(connectionString)
    logger = new EventLogger()
    await proxy.listen()
    await provision()
    await channel.assertExchange(TestUnsubscribedEvent.NAME, 'fanout')
    await proxy.close()
  })

  beforeEach(async () => {
    proxy = new TcpProxy(connectionString)
    await proxy.listen()
    logger = new EventLogger()
    tasks = []
    await channel.purgeQueue(queueName)
    await channel.purgeQueue(deadLetterQueueName)
    await channel.assertQueue(sinkQueueName)
    await channel.bindQueue(sinkQueueName, TestTask.NAME, '')
    await channel.consume(
      sinkQueueName,
      message => {
        if (message) {
          tasks.push(message)
          taskEvents.emit('received')
        }
      },
      { noAck: true }
    )
  })

  afterEach(async () => {
    proxy.poison = undefined
    proxy.refuseConnections = false
    proxy.delay = 0
    proxy.release()
    await Promise.all(buses.splice(0).map(async b => b.dispose()))
    await proxy.close()
    await channel.deleteQueue(sinkQueueName)
  })

  afterAll(async () => {
    for (const { name } of await getQueues(queueName)) {
      await channel.deleteQueue(name)
    }
    for (const { NAME } of [
      TestTask,
      TestJob,
      TestFinishJob,
      TestUnlistedCommand,
      TestUnsubscribedEvent
    ]) {
      await channel.deleteExchange(NAME)
    }
    await connection.close()
  })

  describe.each<
    [string, (message: Command) => Promise<void>, InMemoryPersistence?]
  >([
    ['a message is sent', async message => bus.send(message)],
    [
      'a message is sent with the outbox',
      async message => bus.transaction(async tx => tx.send(message)),
      new InMemoryPersistence()
    ]
  ])('when %s', (_name, send, persistence) => {
    beforeEach(async () =>
      startBus(c =>
        persistence
          ? c
              .withHandler(handleNothing)
              .withPersistence(persistence)
              .withOutbox()
          : c.withHandler(handleNothing)
      )
    )

    const verifyReceived = async (value: string) => {
      const copies = tasks.filter(task => valuesOf([task])[0] === value)
      expect(copies.length).toBeGreaterThanOrEqual(1)
      expect(copies.length).toBeLessThanOrEqual(2)
      expect(
        new Set(copies.map(({ properties }) => properties.messageId)).size
      ).toEqual(1)
      if (persistence) {
        // After any lease, so it finds everything that's stored
        expect(
          await persistence.claimDueOutgoingMessages({
            replies: false,
            limit: 10,
            leaseMs: 1,
            maxLeaseMs: 1,
            now: new Date(Date.now() + 3_600_000)
          })
        ).toEqual([])
      }
    }

    it('should arrive if the connection is lost before the broker has it', async () => {
      proxy.holdRequests = true
      const requested = proxy.nextRequest()
      const sent = send(new TestTask('before'))
      await requested
      proxy.drop()
      proxy.holdRequests = false
      await sent
      await tasksReceived('before')
      await verifyReceived('before')
    })

    it('should arrive if the connection is lost before the broker confirms it', async () => {
      proxy.holdReplies = true
      const sent = send(new TestTask('after'))
      await tasksReceived('after')
      proxy.drop()
      proxy.holdReplies = false
      await sent
      await verifyReceived('after')
    })
  })

  describe('when some messages make the broker close the connection', () => {
    it.each([
      // The first loss doesn't tell which one it is, and the second only which group it's in
      [1, 4],
      [3, 8]
    ])(
      'should only reject those: %d, with %d lost connections',
      async (poisoned, losses) => {
        await startBus(c => c.withHandler(handleNothing))
        proxy.poison = { marker: 'poison', action: 'close' }
        const healthy = range('healthy', 100)

        // Those confirmed before the first loss would change how the rest are grouped, and so the number of losses
        proxy.holdReplies = true
        const lost = logger.logged('Lost connection')
        const sends = healthy.map(async value => bus.send(new TestTask(value)))
        const rejected = range('poison', poisoned).map(async value =>
          bus.send(new TestTask(value)).catch((e: unknown) => e)
        )
        await lost
        proxy.release()

        await Promise.all(sends)
        for (const error of await Promise.all(rejected)) {
          expect(error).toMatchObject({
            reason: RabbitMqNotConfirmedReason.Refused,
            mayArrive: true
          })
        }
        await tasksReceived(...healthy)
        expect(proxy.poisonedCount).toEqual(losses)
      }
    )

    it.each([
      // Headers can't be split over frames, so RabbitMQ closes the connection
      ['connection', 501, attributesOf(9_000), {}, true],
      // CC has to be a list, or RabbitMQ closes the channel
      ['channel', 406, attributesOf(0), { CC: 'not-a-list' }, false]
    ])(
      'should only reject those that RabbitMQ itself closes the %s for',
      async (_name, code, attributes, headers, mayArrive) => {
        await startBus(c => c.withHandler(handleNothing), {
          connectionString: `${proxy.connectionString}?frameMax=8192`
        })
        const healthy = range('healthy', 100)
        const send = async (value: string) => bus.send(new TestTask(value))

        const sends = healthy.slice(0, 50).map(send)
        const refused = sut
          .send(new TestTask('refused'), attributes, { headers })
          .catch((e: unknown) => e)
        sends.push(...healthy.slice(50).map(send))

        await Promise.all(sends)
        expect(await refused).toMatchObject({
          reason: RabbitMqNotConfirmedReason.Refused,
          mayArrive,
          error: { code }
        })
        await tasksReceived(...healthy)
        expect(valuesOf(tasks)).not.toContain('refused')
      }
    )

    it('should reject one that it takes seconds to close it for', async () => {
      await startBus(c => c.withHandler(handleNothing))
      proxy.poison = { marker: 'poison', action: 'close', closeDelay: 3_500 }

      const rejected = bus.send(new TestTask('poison')).catch((e: unknown) => e)
      const sent = bus.send(new TestTask('healthy'))

      expect(await rejected).toMatchObject({
        reason: RabbitMqNotConfirmedReason.Refused
      })
      await sent
      expect(proxy.poisonedCount).toEqual(3)
    })
  })

  describe('when the broker closes the connection with an error while messages go unconfirmed', () => {
    it('should not hold up other messages, however often it does', async () => {
      await startBus(c => c.withHandler(handleNothing))
      proxy.loseConfirms = true
      const unconfirmed = range('unconfirmed', 100)
      const sends = unconfirmed.map(async value =>
        bus.send(new TestTask(value))
      )
      await tasksReceived(...unconfirmed)

      for (const value of range('healthy', 4)) {
        proxy.closeWithError()
        const startedAt = Date.now()
        sends.push(bus.send(new TestTask(value)))
        await tasksReceived(value)
        expect(Date.now() - startedAt).toBeLessThan(2_000)
      }

      proxy.loseConfirms = false
      proxy.drop()
      await Promise.all(sends)
    })
  })

  describe('when messages are lost with every connection they are sent on, without an error', () => {
    it('should send them again for as long as it takes, and reject none', async () => {
      await startBus(c => c.withHandler(handleNothing))
      proxy.poison = { marker: 'dropped', action: 'drop' }
      const values = [...range('during', 20), 'dropped', ...range('after', 20)]

      const sends = values.map(async value => bus.send(new TestTask(value)))
      while (proxy.poisonedCount < 10) {
        await proxy.nextRequest()
      }
      proxy.poison = undefined

      await Promise.all(sends)
      await tasksReceived(...values)
    })
  })

  describe('when a message has too many headers', () => {
    it('should reject it without losing the connection or repeating what is being handled', async () => {
      const handling = new EventEmitter()
      const release = deferred()
      const handled: string[] = []
      await startBus(c =>
        c.withHandler(
          handlerFor(TestJob, async ({ value }, _attributes, ctx) => {
            handled.push(value)
            handling.emit('started')
            await release.promise
            await ctx.send(new TestTask('handled'))
          })
        )
      )
      const connections = proxy.connectionCount
      const started = once(handling, 'started')
      await bus.send(new TestJob('job'))
      await started

      const error = await bus
        .send(new TestTask('large'), attributesOf(MAX_SENT_HEADERS))
        .catch((e: unknown) => e)
      release.resolve()
      await tasksReceived('handled')

      expect(error).toBeInstanceOf(MessageNotSendable)
      expect(proxy.connectionCount).toEqual(connections)
      expect(handled).toEqual(['job'])
      expect(valuesOf(tasks)).not.toContain('large')
    })
  })

  describe('when an exchange is used for the first time', () => {
    it('should share one check between thousands of sends', async () => {
      await startBus(c => c.withHandler(handleNothing).withAutoProvision())
      const sends = Array.from({ length: 3_000 }, async () =>
        bus.send(new TestUnlistedCommand())
      )
      await expect(Promise.all(sends)).resolves.toHaveLength(3_000)
    })

    it('should check it again if the connection is lost first', async () => {
      await startBus(c => c.withHandler(handleNothing))
      await channel.assertExchange(TestUnlistedCommand.NAME, 'fanout')
      proxy.holdRequests = true
      const requested = proxy.nextRequest()
      const sends = Array.from({ length: 100 }, async () =>
        bus.send(new TestUnlistedCommand())
      )
      await requested
      proxy.drop()
      proxy.holdRequests = false
      await expect(Promise.all(sends)).resolves.toHaveLength(100)
    })
  })

  describe('when an exchange is deleted after it was used', () => {
    it('should only reject its messages, and not repeat what is being handled', async () => {
      const handling = new EventEmitter()
      const release = deferred()
      const handled: string[] = []
      await channel.assertExchange(TestUnlistedCommand.NAME, 'fanout')
      await startBus(c =>
        c.withHandler(
          handlerFor(TestJob, async ({ value }, _attributes, ctx) => {
            handled.push(value)
            handling.emit('started')
            await release.promise
            await ctx.send(new TestTask('handled'))
          })
        )
      )
      await bus.send(new TestUnlistedCommand())
      const started = once(handling, 'started')
      await bus.send(new TestJob('job'))
      await started
      await channel.deleteExchange(TestUnlistedCommand.NAME)

      const healthy = range('healthy', 20)
      const sends = healthy.map(async value => bus.send(new TestTask(value)))
      const error = await bus
        .send(new TestUnlistedCommand())
        .catch((e: unknown) => e)
      await Promise.all(sends)
      release.resolve()
      await tasksReceived(...healthy, 'handled')

      expect(error).toBeInstanceOf(ResourcesNotProvisioned)
      expect(handled).toEqual(['job'])
      expect(
        logger.warnings.filter(m =>
          m.includes('closed the channel that messages are sent on')
        )
      ).toHaveLength(1)
    })
  })

  describe('when a message is larger than the broker accepts', () => {
    it('should reject it, and the next without sending it', async () => {
      await startBus(c => c.withHandler(handleNothing))
      const { version } = connection.connection.serverProperties
      // The default max_message_size
      const limit = (version.startsWith('3.') ? 128 : 16) * 1024 * 1024
      const refused = {
        reason: RabbitMqNotConfirmedReason.Refused,
        mayArrive: false,
        error: { code: 406 }
      }
      const send = async (value: string) =>
        bus.send(new TestTask(value)).catch((e: unknown) => e)

      expect(await send('x'.repeat(limit))).toMatchObject(refused)
      const { receivedBytes } = proxy
      expect(await send('y'.repeat(limit))).toMatchObject(refused)
      expect(proxy.receivedBytes - receivedBytes).toBeLessThan(limit)

      await bus.send(new TestTask('small'))
      await tasksReceived('small')
    })
  })

  describe('when a queue is full and refuses messages', () => {
    const fullQueueName = `${queueName}-full`

    beforeEach(async () => {
      await channel.assertExchange(TestUnlistedCommand.NAME, 'fanout')
      await channel.assertQueue(fullQueueName, {
        arguments: { 'x-max-length': 1, 'x-overflow': 'reject-publish' }
      })
      await channel.bindQueue(fullQueueName, TestUnlistedCommand.NAME, '')
    })

    afterEach(async () => channel.deleteQueue(fullQueueName))

    it('should reject the message', async () => {
      await startBus(c => c.withHandler(handleNothing))
      await bus.send(new TestUnlistedCommand())
      // A classic queue may take one more than its limit
      const error = await (async () => {
        await bus.send(new TestUnlistedCommand())
        await bus.send(new TestUnlistedCommand())
      })().catch((e: unknown) => e)
      expect(error).toBeInstanceOf(RabbitMqMessageNotConfirmed)
      expect(error).toMatchObject({
        reason: RabbitMqNotConfirmedReason.Nacked,
        mayArrive: true
      })
    })
  })

  describe('when a reply is sent to a queue that does not exist', () => {
    it('should dead-letter the request with EndpointNotFound', async () => {
      const replyTo = `${queueName}-missing-${randomUUID()}`
      await startBus(c =>
        c.withHandler(
          handlerFor(TestJob, async (_job, _attributes, ctx) =>
            ctx.reply(new TestTask('reply'))
          )
        )
      )
      await bus.send(new TestJob('job'), { replyTo })
      const message = await nextMessage(deadLetterQueueName)
      expect(failureOf(message)).toMatchObject({
        error: { name: EndpointNotFound.name },
        failedAttempts: 1
      })
    })
  })

  describe('when an event has no subscribers', () => {
    it('should resolve', async () => {
      await startBus(c => c.withHandler(handleNothing))
      await expect(
        bus.publish(new TestUnsubscribedEvent())
      ).resolves.toBeUndefined()
    })
  })

  describe('when the broker blocks the connection', () => {
    beforeEach(async () => {
      await startBus(c => c.withHandler(handleNothing))
      const blocked = logger.logged('stopped reading from the connection')
      proxy.block()
      await blocked
    })

    it('should not write a message with a time limit', async () => {
      const { receivedBytes } = proxy
      const error = await sut
        .send(new TestTask('stored'), undefined, { timeoutMs: 100 })
        .catch((e: unknown) => e)
      expect(error).toMatchObject({
        reason: RabbitMqNotConfirmedReason.TimedOut,
        mayArrive: false
      })
      expect(proxy.receivedBytes).toEqual(receivedBytes)
    })

    it('should write any other, and resolve once it is confirmed', async () => {
      proxy.holdReplies = true
      const sent = bus.send(new TestTask('blocked'))
      await tasksReceived('blocked')
      expect(await isPending(sent)).toEqual(true)
      proxy.unblock()
      proxy.release()
      await sent
    })
  })

  describe('when the check of an exchange is not answered within the time limit', () => {
    it('should reject the message, and not send it later', async () => {
      await startBus(c => c.withHandler(handleNothing))
      await channel.assertExchange(TestUnlistedCommand.NAME, 'fanout')
      await channel.bindQueue(sinkQueueName, TestUnlistedCommand.NAME, '')
      proxy.holdRequests = true
      const error = await sut
        .send(new TestUnlistedCommand(), undefined, { timeoutMs: 100 })
        .catch((e: unknown) => e)
      expect(error).toMatchObject({
        reason: RabbitMqNotConfirmedReason.TimedOut,
        mayArrive: false
      })

      proxy.release()
      // Its check is shared, so the first would be sent before this one
      await bus.send(new TestUnlistedCommand())
      await bus.send(new TestTask('later'))
      await tasksReceived('later')
      expect(
        tasks.filter(({ fields }) =>
          fields.exchange.includes('unlisted-command')
        )
      ).toHaveLength(1)
    })
  })

  describe('when a workflow sends a message without the outbox', () => {
    let finishing: Promise<unknown>
    let release: () => void

    /**
     * Starts a bus whose workflow is about to send `TestTask('job')`
     */
    const startWorkflow = async (
      configure: (c: BusConfiguration) => BusConfiguration = c => c
    ) => {
      const events = new EventEmitter()
      const gate = deferred()
      release = gate.resolve
      await startBus(c =>
        configure(
          c.withPersistence(new InMemoryPersistence()).withWorkflow(
            testJobWorkflow(
              () => events.emit('started'),
              async () => {
                events.emit('finishing')
                await gate.promise
              }
            )
          )
        )
      )
      const started = once(events, 'started')
      finishing = once(events, 'finishing')
      await bus.send(new TestJob('job'))
      await started
      await bus.send(new TestFinishJob('job'))
      await finishing
    }

    it('should send it once the connection is back', async () => {
      await startWorkflow()
      proxy.refuseConnections = true
      proxy.drop()
      release()
      await logger.logged('Lost connection')
      proxy.refuseConnections = false
      await tasksReceived('job')
    })

    it('should keep dispose() waiting while it cannot be written, with a warning', async () => {
      await startWorkflow()
      proxy.refuseConnections = true
      const lost = logger.logged('Lost connection')
      proxy.drop()
      await lost
      release()
      const warned = logger.logged(WAITING)
      const disposed = bus.dispose()
      await warned
      expect(await isPending(disposed)).toEqual(true)

      proxy.refuseConnections = false
      await disposed
      await tasksReceived('job')
    })

    it('should keep dispose() waiting if it was written before the connection was lost, then send it again', async () => {
      await startWorkflow()
      proxy.holdRequests = true
      const requested = proxy.nextRequest()
      release()
      await requested
      proxy.refuseConnections = true
      proxy.drop()
      const warned = logger.logged(WAITING)
      const disposed = bus.dispose()
      await warned
      expect(await isPending(disposed)).toEqual(true)

      proxy.holdRequests = false
      proxy.refuseConnections = false
      await disposed
      await tasksReceived('job')
    })

    it('should keep dispose() waiting while the broker has blocked the connection', async () => {
      await startWorkflow()
      const blocked = logger.logged('stopped reading from the connection')
      proxy.block()
      await blocked
      proxy.holdRequests = true
      release()
      const warned = logger.logged(WAITING)
      const disposed = bus.dispose()
      await warned
      expect(await isPending(disposed)).toEqual(true)
      expect(valuesOf(tasks)).not.toContain('job')

      proxy.unblock()
      proxy.release()
      await disposed
      await tasksReceived('job')
    })
  })

  describe.each<[string, () => Promise<void>]>([
    [
      'is down',
      async () => {
        proxy.refuseConnections = true
        const lost = logger.logged('Lost connection')
        proxy.drop()
        await lost
      }
    ],
    [
      'is blocked',
      async () => {
        const blocked = logger.logged('stopped reading from the connection')
        proxy.block()
        await blocked
      }
    ]
  ])('when a workflow sends a message with the outbox', (state, breakIt) => {
    it(`should let dispose() return while the connection ${state}, and another instance send it`, async () => {
      const persistence = new InMemoryPersistence()
      const gate = deferred()
      const events = new EventEmitter()
      const configure = (c: BusConfiguration) =>
        c
          .withPersistence(persistence)
          .withOutbox()
          .withWorkflow(
            testJobWorkflow(
              () => events.emit('started'),
              async () => {
                events.emit('finishing')
                await gate.promise
              }
            )
          )
      const { instance: second } = buildBus({ connectionString }, configure)
      await startBus(configure)
      const started = once(events, 'started')
      await bus.send(new TestJob('job'))
      await started
      const finishing = once(events, 'finishing')
      await bus.send(new TestFinishJob('job'))
      await finishing
      await breakIt()

      const disposed = bus.dispose()
      gate.resolve()
      await disposed
      expect(valuesOf(tasks)).not.toContain('job')

      await second.initialize()
      await second.start()
      await tasksReceived('job')
    })
  })

  describe('when the broker stops answering while a handler sends many messages', () => {
    it('should keep dispose() waiting until all of them are confirmed', async () => {
      const values = range('many', 400)
      const events = new EventEmitter()
      await startBus(c =>
        c.withHandler(
          handlerFor(TestJob, async (_job, _attributes, ctx) => {
            events.emit('handling')
            await Promise.all(
              values.map(async value => ctx.send(new TestTask(value)))
            )
          })
        )
      )
      events.once('handling', () => (proxy.holdRequests = true))
      const handling = once(events, 'handling')
      await bus.send(new TestJob('job'))
      await handling
      const warned = logger.logged(WAITING)
      const disposed = bus.dispose()
      await warned
      expect(await isPending(disposed)).toEqual(true)

      proxy.release()
      await disposed
      await tasksReceived(...values)
    })
  })

  describe('when the bus is started again while a message waits to be sent', () => {
    it('should not limit it any more', async () => {
      await startBus(c => c.withHandler(handleNothing))
      proxy.refuseConnections = true
      const lost = logger.logged('Lost connection')
      proxy.drop()
      await lost
      const sent = bus.send(new TestTask('waiting'))
      // The bus takes longer than the limit to stop, since its workers finish their wait for messages
      await sut.stop()
      const started = sut.start()
      // Takes longer than the limit
      await sut
        .send(new TestTask('stored'), undefined, { timeoutMs: 300 })
        .catch(() => undefined)
      expect(await isPending(sent)).toEqual(true)
      expect(logger.warnings.filter(m => m.includes(WAITING))).toHaveLength(0)
      proxy.refuseConnections = false
      await Promise.all([sent, started])
      await tasksReceived('waiting')
    })
  })

  describe('when the bus is started again while the connection is lost', () => {
    it('should fail to start once the connection is given up on', async () => {
      await startBus(c => c.withHandler(handleNothing), {
        connectionRecovery: {
          initialDelay: 20,
          maxDelay: 100,
          jitter: 0,
          maxRetries: 3
        }
      })
      await bus.stop()
      proxy.refuseConnections = true
      const lost = logger.logged('RabbitMQ channel closed')
      proxy.drop()
      await lost
      await expect(bus.start()).rejects.toBeInstanceOf(
        RabbitMqConnectionRecoveryFailed
      )
    })
  })

  describe('when the bus is disposed', () => {
    it.each<[string, (c: BusConfiguration) => BusConfiguration]>([
      ['a bus that receives', c => c.withHandler(handleNothing)],
      ['a send-only bus', c => c.asSendOnly()]
    ])(
      'should confirm all the messages being sent by %s, and reject later ones',
      async (_name, configure) => {
        await startBus(configure, {}, SLOW_BROKER_STOP_TIMEOUT_MS)
        const values = range('disposed', 500)
        const sends = values.map(async value => bus.send(new TestTask(value)))
        await bus.dispose()
        await Promise.all(sends)
        await tasksReceived(...values)
        await expect(bus.send(new TestTask('late'))).rejects.toBeInstanceOf(
          InvalidOperation
        )
      }
    )

    it('should return within its limits while the broker does not answer, and reject what was sent', async () => {
      await startBus(c => c.withHandler(handleNothing))
      proxy.holdRequests = true
      const sent = bus.send(new TestTask('unanswered')).catch((e: unknown) => e)
      const startedAt = Date.now()
      await bus.dispose()
      expect(Date.now() - startedAt).toBeLessThan(2_000)
      expect(await sent).toMatchObject({
        reason: RabbitMqNotConfirmedReason.Stopped,
        mayArrive: true
      })
    })

    describe('and the broker has blocked the connection', () => {
      beforeEach(async () => {
        // Long enough for a busy broker to confirm everything once it reads again
        await startBus(c => c.withHandler(handleNothing), {}, 1_000)
        const blocked = logger.logged('stopped reading from the connection')
        proxy.block()
        await blocked
        proxy.holdRequests = true
        proxy.holdReplies = true
      })

      it('should return within its limits when nothing is being sent', async () => {
        const startedAt = Date.now()
        await bus.dispose()
        expect(Date.now() - startedAt).toBeLessThan(4_000)
      })

      it('should wait until what is being sent is confirmed', async () => {
        const values = range('blocked', 300)
        const sends = values.map(async value => bus.send(new TestTask(value)))
        const warned = logger.logged(WAITING)
        const disposed = bus.dispose()
        await warned
        expect(await isPending(disposed)).toEqual(true)

        proxy.unblock()
        proxy.release()
        await disposed
        await Promise.all(sends)
        await tasksReceived(...values)
      })
    })
  })

  describe('when the bus is disposed while a message waits for the check of its exchange', () => {
    /**
     * Starts a bus that hasn't sent a task, so the first one waits for its exchange to be checked. It only sends, so
     * nothing else holds up the transport's close.
     */
    const startUnchecked = async (
      timeoutMs?: number,
      configure: (c: BusConfiguration) => BusConfiguration = c => c
    ) => {
      ;({ transport: sut, instance: bus } = buildBus(
        {},
        c => configure(c.asSendOnly()),
        timeoutMs
      ))
      await bus.initialize()
    }

    /**
     * Sends a message and disposes the bus straight away
     * @returns what the send failed with, and how long disposing took
     */
    const sendAndDispose = async (message: Command = new TestTask('last')) => {
      const startedAt = Date.now()
      const [error] = await Promise.all([
        bus.send(message).catch((e: unknown) => e),
        bus.dispose()
      ])
      return { error, elapsedMs: Date.now() - startedAt }
    }

    it.each([
      ['is the first it sends', async () => undefined],
      ['follows another', async () => bus.publish(new TestUnsubscribedEvent())]
    ])('should send it when it %s', async (_name, sendBefore) => {
      await startUnchecked(SLOW_BROKER_STOP_TIMEOUT_MS)
      await sendBefore()
      // The check takes several round trips, so it's still in progress when the transport closes
      proxy.delay = 50
      expect((await sendAndDispose()).error).toBeUndefined()
      await tasksReceived('last')
    })

    it('should reject it with ResourcesNotProvisioned if the exchange is missing', async () => {
      await channel.deleteExchange(TestUnlistedCommand.NAME)
      await startUnchecked(SLOW_BROKER_STOP_TIMEOUT_MS)
      proxy.delay = 50
      expect(
        (await sendAndDispose(new TestUnlistedCommand())).error
      ).toBeInstanceOf(ResourcesNotProvisioned)
    })

    it('should reject it within its limits while the broker does not answer', async () => {
      await startUnchecked()
      proxy.holdRequests = true
      const { error, elapsedMs } = await sendAndDispose()
      expect(elapsedMs).toBeLessThan(2_000)
      expect(error).toMatchObject({
        reason: RabbitMqNotConfirmedReason.Stopped,
        mayArrive: false
      })
    })

    it('should return within the time of withShutdownTimeout() while the broker does not answer', async () => {
      await startUnchecked(20_000, c => c.withShutdownTimeout(500))
      proxy.holdRequests = true
      const { error, elapsedMs } = await sendAndDispose()
      expect(elapsedMs).toBeLessThan(4_000)
      expect(error).toMatchObject({
        reason: RabbitMqNotConfirmedReason.Stopped
      })
    })

    it('should reject it within its limits while the broker has blocked the connection', async () => {
      await startUnchecked()
      const blocked = logger.logged('stopped reading from the connection')
      proxy.block()
      await blocked
      proxy.holdRequests = true
      const { error, elapsedMs } = await sendAndDispose()
      expect(elapsedMs).toBeLessThan(2_000)
      expect(error).toMatchObject({
        reason: RabbitMqNotConfirmedReason.Stopped
      })
    })

    it('should reject it at once if the connection was lost', async () => {
      await startUnchecked(20_000)
      proxy.refuseConnections = true
      const lost = logger.logged('Lost connection')
      proxy.drop()
      await lost
      const { error, elapsedMs } = await sendAndDispose()
      expect(elapsedMs).toBeLessThan(2_000)
      expect(error).toMatchObject({
        reason: RabbitMqNotConfirmedReason.Stopped
      })
    })

    it('should reject it at once if the connection is lost meanwhile', async () => {
      await startUnchecked(20_000)
      proxy.refuseConnections = true
      proxy.holdRequests = true
      const checking = proxy.nextRequest()
      const disposed = sendAndDispose()
      await checking
      proxy.drop()
      const { error, elapsedMs } = await disposed
      expect(elapsedMs).toBeLessThan(2_000)
      expect(error).toMatchObject({
        reason: RabbitMqNotConfirmedReason.Stopped
      })
    })
  })

  describe('when messages are sent after the bus was stopped, and the broker does not answer', () => {
    const timeoutMs = 1_500

    it('should reject them within the time of withShutdownTimeout(), and dispose the bus', async () => {
      await startBus(c =>
        c.withHandler(handleNothing).withShutdownTimeout(timeoutMs)
      )
      proxy.holdRequests = true
      const startedAt = Date.now()
      await bus.stop()
      const errors: unknown[] = []
      for (const value of range('late', 5)) {
        errors.push(
          await bus.send(new TestTask(value)).catch((e: unknown) => e)
        )
      }
      await bus.dispose()
      expect(Date.now() - startedAt).toBeLessThan(timeoutMs + 2_500)
      errors.forEach(error =>
        expect(error).toBeInstanceOf(SendTimedOutAtShutdown)
      )
    })

    it('should wait for it without the setting, and lose nothing', async () => {
      await startBus(c => c.withHandler(handleNothing))
      await bus.stop()
      proxy.holdRequests = true
      const sent = bus.send(new TestTask('paused'))
      await proxy.nextRequest()
      // Longer than the transport waits when it stops
      await sleep(3 * stopTimeoutMs)
      expect(await isPending(sent)).toEqual(true)
      proxy.release()
      await sent
      await tasksReceived('paused')
    })
  })

  describe('when the bus is disposed with withShutdownTimeout(), and the broker has blocked what was sent', () => {
    it('should leave the transport to wait for it shortly after the time is up', async () => {
      await startBus(c =>
        c.withHandler(handleNothing).withShutdownTimeout(1_000)
      )
      const blocked = logger.logged('stopped reading from the connection')
      proxy.block()
      await blocked
      proxy.holdRequests = true
      proxy.holdReplies = true
      const sent = bus.send(new TestTask('blocked')).catch(() => undefined)
      const startedAt = Date.now()
      await bus.dispose()
      expect(Date.now() - startedAt).toBeGreaterThan(900)
      expect(Date.now() - startedAt).toBeLessThan(4_000)
      proxy.unblock()
      proxy.release()
      await sent
    })
  })

  describe('when a message is sent', () => {
    it.each([
      ['by default', undefined, 2],
      ['with persistentMessages: false', false, 1]
    ])(
      'should have the right delivery mode %s',
      async (_name, persistentMessages, deliveryMode) => {
        await startBus(c => c.withHandler(handleNothing), {
          persistentMessages
        })
        await tasksReceived('first')
        expect(tasks[0].properties.deliveryMode).toEqual(deliveryMode)
      }
    )
  })

  describe('when the broker closes the connection in the same bytes as a reply', () => {
    /**
     * Starts a bus that hasn't sent anything, so its first send opens the channel for sends
     */
    const startUnsent = async (
      configure: (c: BusConfiguration) => BusConfiguration = c => c
    ) => {
      ;({ transport: sut, instance: bus } = buildBus({}, c =>
        configure(c.withHandler(handleNothing))
      ))
      await bus.initialize()
      await bus.start()
    }

    it.each<
      [
        string,
        TcpProxy['closeWithReply'],
        (c: BusConfiguration) => BusConfiguration
      ]
    >([
      ['is opened', { reply: REPLIES.prefetchSet, after: 1 }, c => c],
      [
        'declares the topology',
        // It binds the service queue to its own exchange and that of `TestJob`
        { reply: REPLIES.queueBound, after: 2 },
        c => c.withAutoProvision()
      ]
    ])(
      'should send what waited for a channel that closed as it %s',
      async (_name, closeWithReply, configure) => {
        await startUnsent(configure)
        proxy.closeWithReply = closeWithReply
        await bus.send(new TestTask('waited'))
        expect(proxy.closeWithReply).toBeUndefined()
        await tasksReceived('waited')
      }
    )

    it('should connect again when that is the reply that opens it', async () => {
      const handling = new EventEmitter()
      await startBus(c =>
        c.withHandler(
          handlerFor(TestJob, ({ value }) => void handling.emit(value))
        )
      )
      proxy.closeWithReply = { reply: REPLIES.connectionOpened, after: 1 }
      proxy.drop()
      const handled = once(handling, 'job')
      await bus.send(new TestJob('job'))
      await handled
      expect(proxy.closeWithReply).toBeUndefined()
    })
  })

  describe('when a binding is gone once the channel for sends is opened again', () => {
    it('should declare it before sending', async () => {
      const handling = new EventEmitter()
      await startBus(c =>
        c
          .withAutoProvision()
          .withHandler(
            handlerFor(TestJob, ({ value }) => void handling.emit(value))
          )
      )
      await channel.unbindQueue(queueName, TestJob.NAME, '')
      // RabbitMQ closes the channel, since CC has to be a list
      await expect(
        sut.send(new TestTask('refused'), attributesOf(0), {
          headers: { CC: 'not-a-list' }
        })
      ).rejects.toMatchObject({ reason: RabbitMqNotConfirmedReason.Refused })
      const handled = once(handling, 'job')
      await bus.send(new TestJob('job'))
      await handled
    })
  })

  describe('when the connection is lost while the service queue is missing', () => {
    afterEach(provision)

    it('should send once it reconnects', async () => {
      await startBus(c => c.withHandler(handleNothing))
      await channel.deleteQueue(queueName)
      proxy.drop()
      await bus.send(new TestTask('missing-queue'))
      await tasksReceived('missing-queue')
    })
  })

  describe('when a message waits for the deleted service queue, and that is recreated with other arguments', () => {
    afterEach(async () => {
      await channel.deleteQueue(queueName)
      await provision()
    })

    it('should reject it', async () => {
      await startBus(c => c.withAutoProvision().withHandler(handleNothing))
      // So that the bus can't declare the queue in between
      proxy.holdRequests = true
      const cancelled = logger.logged('cancelled the consumer')
      await channel.deleteQueue(queueName)
      await channel.assertQueue(queueName, {
        arguments: { 'x-max-length': 10 }
      })
      await cancelled
      const sent = bus.send(new TestJob('waiting')).catch((e: unknown) => e)
      expect(await isPending(sent)).toEqual(true)

      proxy.release()
      expect(await sent).toBeInstanceOf(RabbitMqTopologyRefused)
    })
  })

  describe('when the service queue is deleted while the topology is refused', () => {
    const retryQueueName = `${queueName}-retry-64ms`

    afterEach(async () => {
      await channel.deleteQueue(retryQueueName)
      await provision()
    })

    /**
     * Starts a bus that goes on consuming while RabbitMQ refuses its topology
     */
    const startRefused = async () => {
      ;({ transport: sut, instance: bus } = buildBus({}, c =>
        c.withAutoProvision().withHandler(handleNothing)
      ))
      await bus.initialize()
      await bus.start()
      await channel.deleteQueue(retryQueueName)
      await channel.assertQueue(retryQueueName)
      // Declares the topology again
      const refused = logger.logged('refused to declare')
      await bus.send(new TestTask('first'))
      await refused
    }

    it('should still reject a message it handles, before it has tried to declare the queue', async () => {
      await startRefused()
      proxy.holdRequests = true
      const cancelled = logger.logged('cancelled the consumer')
      await channel.deleteQueue(queueName)
      await cancelled
      const sent = bus.send(new TestJob('refused')).catch((e: unknown) => e)
      expect(await isPending(sent)).toEqual(false)
      expect(await sent).toBeInstanceOf(RabbitMqTopologyRefused)
    })

    /**
     * Stops and disposes the bus while its service queue is gone and a message it received wasn't read
     */
    const stopWithUnread = async (headers: Record<string, unknown>) => {
      await startRefused()

      // The bus hears of the message and that its consumer was cancelled once it's stopping
      proxy.holdReplies = true
      enqueue(new TestJob('unread'), headers)
      // A quorum queue doesn't count a message it hasn't written yet
      await channel.waitForConfirms()
      while ((await channel.checkQueue(queueName)).messageCount) {
        await sleep(10)
      }
      await channel.deleteQueue(queueName)
      while (!proxy.isReplyHeld(REPLIES.consumerCancelled)) {
        await sleep(10)
      }
      const stopped = bus.stop()
      proxy.release()
      await stopped
      await bus.dispose()
    }

    it('should dead-letter a message that was not read when it stops, as its queue cannot take it back', async () => {
      await stopWithUnread({})
      const message = await nextMessage(deadLetterQueueName)
      expect(valuesOf([message])).toEqual(['unread'])
      expect(failureOf(message)!.error.name).toEqual('RabbitMqTopologyRefused')
    })

    it('should dead-letter one whose headers leave no room for a retry', async () => {
      const room = MAX_HEADERS - sizeOfHeaders({ 'x-large': '' })
      await stopWithUnread({ 'x-large': 'x'.repeat(room) })
      const message = await nextMessage(deadLetterQueueName)
      expect(valuesOf([message])).toEqual(['unread'])
      expect(failureOf(message)).toMatchObject({
        error: { name: 'MessageNotSendable' },
        failedAttempts: 0
      })
    })
  })

  describe('when the headers of a received message leave little room', () => {
    const base = {
      attributes: '{"tenant":"acme"}',
      stickyAttributes: '{"workflowId":"1"}',
      sentAt: '2026-01-01T00:00:00.000Z'
    }

    /**
     * Makes one header larger, to leave `room` bytes under the limit
     */
    const fill = (
      headers: Record<string, unknown>,
      name: string,
      toValue: (padding: string) => string,
      room: number
    ) => {
      const empty = sizeOfHeaders({ ...headers, [name]: toValue('') })
      return {
        ...headers,
        [name]: toValue('x'.repeat(MAX_HEADERS - empty - room))
      }
    }

    /**
     * Handles a message with the given headers, whose handler fails, ahead of five others
     */
    const handleAheadOfOthers = async (
      headers: Record<string, unknown>,
      action: ReturnType<typeof retry> | ReturnType<typeof deadLetter>
    ) => {
      const healthy = range('healthy', 5)
      enqueue(new TestJob('bad'), headers, 'bad-id')
      healthy.forEach(value => enqueue(new TestJob(value)))
      const handled: string[] = []
      const events = new EventEmitter()
      const allHandled = once(events, 'healthy-4')
      await startBus(c =>
        c
          .withConcurrency(1)
          .withRecoverability(() => action)
          .withHandler(
            handlerFor(TestJob, ({ value }) => {
              handled.push(value)
              events.emit(value)
              if (value === 'bad') {
                const error = new Error('Failed')
                error.stack = 's'.repeat(4_000)
                throw error
              }
            })
          )
      )
      await allHandled
      expect(handled).toEqual(['bad', ...healthy])
      expect(proxy.connectionCount).toEqual(1)
    }

    const verifyKept = (
      message: ConsumeMessage,
      headers: Record<string, unknown>
    ) => {
      const { attributes, stickyAttributes, sentAt } = headers
      expect(JSON.parse(message.content.toString())).toMatchObject({
        value: 'bad'
      })
      expect(message.properties.messageId).toEqual('bad-id')
      expect(message.properties.headers).toMatchObject({
        attributes,
        stickyAttributes,
        sentAt
      })
    }

    it('should dead-letter it without the stack if that does not fit', async () => {
      const headers = fill(base, 'x-large', padding => padding, 2_000)
      await handleAheadOfOthers(headers, deadLetter())
      const message = await nextMessage(deadLetterQueueName)
      verifyKept(message, headers)
      expect(failureOf(message)?.error).toEqual({
        name: 'Error',
        message: 'Failed'
      })
      expect(message.properties.headers).toHaveProperty('x-large')
      expect(message.properties.headers).not.toHaveProperty('droppedHeaders')
    })

    it.each([
      ['dead-letters', deadLetter()],
      ['retries', retry(1)]
    ])(
      "should dead-letter it with its handler's error, without its largest header, when the policy %s it",
      async (_name, action) => {
        const headers = fill(
          {
            ...base,
            attributes: JSON.stringify({ large: 'x'.repeat(30_000) }),
            'x-tenant': 'acme'
          },
          'x-large',
          padding => padding,
          10
        )
        await handleAheadOfOthers(headers, action)
        const message = await nextMessage(deadLetterQueueName)
        verifyKept(message, headers)
        expect(message.properties.headers).toMatchObject({
          'x-tenant': 'acme',
          droppedHeaders: ['x-large']
        })
        expect(message.properties.headers).not.toHaveProperty('x-large')
        expect(failureOf(message)).toMatchObject({
          error: { message: 'Failed' },
          failedAttempts: 1
        })
      }
    )

    it('should keep it as it was if its attributes leave no room for the failure', async () => {
      const headers = {
        ...base,
        attributes: JSON.stringify({ large: 'x'.repeat(65_250) })
      }
      const retryQueue = `${queueName}-retry-65536ms`
      await channel.purgeQueue(retryQueue)
      await handleAheadOfOthers(headers, deadLetter())
      const message = await nextMessage(retryQueue)
      verifyKept(message, headers)
      expect(message.properties.headers).toEqual(headers)
      expect(message.properties.expiration).toEqual('30000')
    })
  })

  describe('when a message is sent with as many headers as it can have', () => {
    it('should still be retried and dead-lettered whole', async () => {
      const attempts: number[] = []
      await startBus(c =>
        c
          .withRecoverability(({ failedAttempts }) => {
            attempts.push(failedAttempts)
            return failedAttempts < 3 ? retry(1) : deadLetter()
          })
          .withHandler(
            handlerFor(TestJob, () => {
              throw new Error('Failed')
            })
          )
      )
      const isSent = async (size: number) =>
        bus
          .send(new TestJob('large'), {
            ...attributesOf(size),
            messageId: 'large-id'
          })
          .then(
            () => true,
            () => false
          )
      const other = sizeOfHeaders({
        sentAt: new Date().toISOString(),
        attributes: JSON.stringify({ large: '' }),
        stickyAttributes: '{}'
      })
      const largest = MAX_SENT_HEADERS - other
      expect(await isSent(largest + 1)).toEqual(false)
      expect(await isSent(largest)).toEqual(true)

      const { headers } = (await nextMessage(deadLetterQueueName)).properties
      expect(attempts).toEqual([1, 2, 3])
      expect(headers).not.toHaveProperty('droppedHeaders')
      expect(headers?.attributes).toHaveLength(largest + '{"large":""}'.length)
    })
  })

  describe('when stored messages are behind one the broker closes the connection for, on a slow link', () => {
    it('should deliver every one of them', async () => {
      await startBus(c =>
        c
          .withHandler(handleNothing)
          .withPersistence(new InMemoryPersistence())
          .withOutbox()
      )
      const values = range('row', 30)
      proxy.poison = { marker: 'poison', action: 'close' }
      proxy.delay = 20
      let isStreaming = true
      const stream = (async () => {
        for (let i = 0; isStreaming; i++) {
          await Promise.all(
            range(`stream-${i}`, 20).map(async value =>
              bus.send(new TestTask(value))
            )
          )
        }
      })()
      await Promise.all(
        ['poison', ...values].map(async value =>
          bus.transaction(async tx => tx.send(new TestTask(value)))
        )
      )
      await tasksReceived(...values)
      isStreaming = false
      proxy.poison = undefined
      await stream
    })
  })
})
