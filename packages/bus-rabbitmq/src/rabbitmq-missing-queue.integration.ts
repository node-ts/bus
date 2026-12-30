import {
  Bus,
  BusInstance,
  EndpointNotFound,
  FAILURE_HEADER,
  fromFailureHeader,
  handlerFor,
  Logger,
  MessageFailure,
  sleep
} from '@node-ts/bus-core'
import { Channel, ChannelModel, connect } from 'amqplib'
import { EventEmitter, once } from 'events'
import { It, Mock } from 'typemoq'
import { RabbitMqTopologyRefused } from './error'
import { withLimits } from './rabbitmq-limits'
import { RabbitMqTopologyDefinition } from './rabbitmq-topology'
import { RabbitMqTransport } from './rabbitmq-transport'
import { RabbitMqTransportConfiguration } from './rabbitmq-transport-configuration'
import {
  closeConnections,
  createUser,
  deleteUser,
  messageTypes,
  REPLIES,
  setPermissions,
  TcpProxy,
  TestMissingQueueCommand,
  TestMissingQueueTask
} from './test'

const connectionString =
  process.env.RABBITMQ_URL || 'amqp://guest:guest@0.0.0.0'

/**
 * The bus must outlast this many attempts to consume
 */
const MAX_RETRIES = 2

/**
 * How many messages are being handled when the bus stops
 */
const HANDLING_COUNT = 10

/**
 * How long a queue that's back may not be bound yet. It has to be longer than provisioning takes on CI.
 */
const BINDING_TIME_MS = 3_000

/**
 * For tests that replace the queue before the bus notices. RabbitMQ takes a moment to delete a quorum queue, in which the
 * bus would declare its own or consume from it again first.
 */
const REPLACEABLE = { queueType: 'classic' } as const

describe('RabbitMqTransport', () => {
  jest.setTimeout(20_000)

  let connection: ChannelModel
  let channel: Channel

  beforeAll(async () => {
    connection = await connect(connectionString)
    channel = await connection.createChannel()
  })

  afterAll(async () => {
    await channel.deleteExchange(TestMissingQueueCommand.NAME)
    await channel.deleteExchange(TestMissingQueueTask.NAME)
    await connection.close()
  })

  /**
   * A bus that can lose its queue, and a second queue that gets a copy of everything it sends
   */
  const createSut = (
    name: string,
    autoProvision: boolean,
    overrides: Partial<RabbitMqTransportConfiguration> = {},
    concurrency = 1
  ) => {
    const queueName = `@node-ts/bus-rabbitmq-missing-${name}-test`
    const deadLetterQueueName = `${queueName}-dead-letter`
    const configuration: RabbitMqTransportConfiguration = {
      queueName,
      deadLetterQueueName,
      connectionString,
      connectionRecovery: {
        initialDelay: 20,
        maxDelay: 200,
        maxRetries: MAX_RETRIES
      },
      ...overrides
    }
    const sentQueueName = `${queueName}-sent`
    const received = new EventEmitter()
    const retried = new Set<string>()
    const events = new EventEmitter()
    // Every handler that's held listens for its release
    events.setMaxListeners(2 * HANDLING_COUNT)
    let handlingCount = 0
    const handled: string[] = []
    const returned: string[] = []
    const logger = Mock.ofType<Logger>()
    const failures: { queueName: string; error: { message: string } }[] = []
    // Only the first failure is an error, and then one a minute
    for (const level of ['error', 'debug'] as const) {
      logger
        .setup(l =>
          l[level](
            It.is<string>(m => m.includes('no messages are being received')),
            It.isAny()
          )
        )
        .callback((_message, context) => {
          failures.push(context)
          events.emit('failure')
        })
    }
    logger
      .setup(l => l.info('RabbitMQ consumer restored', It.isAny()))
      .callback(() => events.emit('restored'))
    logger
      .setup(l =>
        l.debug(
          It.is<string>(m => m.includes('consumer replaced')),
          It.isAny()
        )
      )
      .callback(() => events.emit('replaced'))
    logger
      .setup(l =>
        l.warn(
          It.is<string>(m => m.includes('Lost connection')),
          It.isAny()
        )
      )
      .callback(() => events.emit('disconnected'))
    logger
      .setup(l =>
        l.warn(
          It.is<string>(m => m.includes('Nothing else has the message')),
          It.isAny()
        )
      )
      .callback(() => events.emit('waiting for a copy'))
    const lost: { messageId: string }[] = []
    logger
      .setup(l =>
        l.error(
          It.is<string>(m => m.includes('the message may be lost')),
          It.isAny()
        )
      )
      .callback((_message, context) => lost.push(context))
    const leftToBroker: { messageId: string }[] = []
    logger
      .setup(l =>
        l.warn(
          It.is<string>(m => m.includes('The broker will redeliver it')),
          It.isAny()
        )
      )
      .callback((_message, context) => leftToBroker.push(context))
    logger
      .setup(l =>
        l.error(
          It.is<string>(m => m.includes('Unable to recover the connection')),
          It.isAny()
        )
      )
      .callback(() => events.emit('gave up'))

    const configure = (transport: RabbitMqTransport, busLogger: Logger) =>
      Bus.configure()
        .withMessageTypes(messageTypes)
        .withTransport(transport)
        .withLogger(() => busLogger)
        .withConcurrency(concurrency)
        .withHandler(
          handlerFor(
            TestMissingQueueCommand,
            async ({ value, holdHandler }, _attributes, ctx) => {
              handled.push(value)
              if (bus.getHandlingContext()!.abandonedDeliveries) {
                returned.push(value)
              }
              received.emit(value)
              if (holdHandler) {
                handlingCount++
                events.emit('handling')
                const [outcome] = await once(events, 'released')
                if (outcome === 'fail') {
                  await ctx.failMessage()
                } else if (outcome === 'retry' && !retried.has(value)) {
                  retried.add(value)
                  await ctx.returnMessage()
                }
              }
            }
          )
        )

    /**
     * Resolves once this many more attempts to consume have failed
     */
    const failed = async (attempts: number) => {
      const target = failures.length + attempts
      while (failures.length < target) {
        await once(events, 'failure')
      }
    }

    /**
     * Declares the topology as a deploy would
     */
    const provision = async () => {
      const provisioner = configure(
        new RabbitMqTransport(configuration),
        Mock.ofType<Logger>().object
      ).build()
      await provisioner.provision()
      await provisioner.dispose()
    }

    const transport = new RabbitMqTransport(
      withLimits(configuration, {
        stopTimeoutMs: 500,
        deliveryCheckMs: 200,
        bindingTimeMs: BINDING_TIME_MS
      })
    )
    const configured = configure(transport, logger.object)
    const bus: BusInstance = (
      autoProvision ? configured.withAutoProvision() : configured
    ).build()

    return {
      bus,
      transport,
      failures,
      /**
       * What was logged about each message that the bus gave up on, though nothing else has it
       */
      lost,
      /**
       * What was logged about each message that couldn't be settled, but that RabbitMQ delivers again
       */
      leftToBroker,
      /**
       * The value of each command that was handled, once for each time
       */
      handled,
      /**
       * The values of those that RabbitMQ had delivered before, without them being settled
       */
      returned,
      provision,
      queueName,
      deadLetterQueueName,
      start: async () => {
        await channel.deleteQueue(queueName)
        await provision()
        await channel.assertQueue(sentQueueName)
        await channel.purgeQueue(sentQueueName)
        await channel.purgeQueue(deadLetterQueueName)
        await channel.bindQueue(sentQueueName, TestMissingQueueCommand.NAME, '')
        await channel.assertExchange(TestMissingQueueTask.NAME, 'fanout')
        await channel.bindQueue(sentQueueName, TestMissingQueueTask.NAME, '')
        await bus.initialize()
        await bus.start()
      },
      /**
       * Resolves once the bus has failed to consume more often than `maxRetries` allows for a lost connection
       */
      outlastRetries: async () => failed(MAX_RETRIES + 2),
      failed,
      restored: async () => once(events, 'restored'),
      /**
       * Resolves once a consumer that was idle is replaced
       */
      replaced: async () => once(events, 'replaced'),
      disconnected: async () => once(events, 'disconnected'),
      /**
       * Resolves once the bus has stopped for long enough to give up on a copy, if the original weren't gone
       */
      waitingForCopy: async () => once(events, 'waiting for a copy'),
      /**
       * Resolves once the bus gives up on reconnecting
       */
      gaveUp: async () => once(events, 'gave up'),
      /**
       * Resolves once the handler holds a command that was sent with `holdHandler`. It completes, fails or retries the command
       * when released.
       */
      handling: async () => once(events, 'handling'),
      release: (outcome: 'complete' | 'fail' | 'retry') =>
        events.emit('released', outcome),
      /**
       * Resolves once this many commands sent with `holdHandler` are being handled
       */
      handlingAll: async (count: number) => {
        const target = handlingCount + count
        while (handlingCount < target) {
          await once(events, 'handling')
        }
      },
      /**
       * Takes every message there is off a queue
       */
      drain: async (queue: string) => {
        const messages: { value: string; failure?: MessageFailure }[] = []
        let message = await channel.get(queue, { noAck: true })
        while (message) {
          messages.push({
            value: JSON.parse(message.content.toString()).value,
            failure: fromFailureHeader(
              message.properties.headers?.[FAILURE_HEADER]
            )
          })
          message = await channel.get(queue, { noAck: true })
        }
        return messages
      },
      /**
       * Takes messages off a queue until there have been this many, since retries take a moment to get there
       */
      drainAll: async (queue: string, count: number) => {
        const values: string[] = []
        for (
          let attempt = 0;
          attempt < 50 && values.length < count;
          attempt++
        ) {
          let message = await channel.get(queue, { noAck: true })
          while (message) {
            values.push(JSON.parse(message.content.toString()).value)
            message = await channel.get(queue, { noAck: true })
          }
          if (values.length < count) {
            await sleep(100)
          }
        }
        return values.sort()
      },
      /**
       * Resolves once a command with each of these values is handled
       */
      receivedAll: async (values: string[]) =>
        Promise.all(values.map(async value => once(received, value))),
      /**
       * Resolves once the queue has no message that wasn't delivered to the bus
       */
      allDelivered: async () => {
        while ((await channel.checkQueue(queueName)).messageCount) {
          await sleep(20)
        }
      },
      nextDeadLetter: async () => {
        for (let attempt = 0; attempt < 50; attempt++) {
          const message = await channel.get(deadLetterQueueName, {
            noAck: true
          })
          if (message) {
            return message.content.toString()
          }
          await sleep(100)
        }
        throw new Error('Nothing was dead-lettered')
      },
      sendAndReceive: async (value: string) => {
        const isReceived = once(received, value)
        await bus.send(new TestMissingQueueCommand(value))
        await isReceived
      },
      /**
       * Whether RabbitMQ has routed a message with this value since it was last called
       */
      wasSent: async (value: string) => {
        let found = false
        let message = await channel.get(sentQueueName, { noAck: true })
        while (message) {
          found ||= JSON.parse(message.content.toString()).value === value
          message = await channel.get(sentQueueName, { noAck: true })
        }
        return found
      },
      /**
       * Declares the queue as provisioning does, without what it does next: binding it
       */
      declareUnbound: async () => {
        const {
          name,
          durable,
          arguments: queueArguments
        } = new RabbitMqTopologyDefinition(
          queueName,
          deadLetterQueueName,
          overrides.queueType ?? 'quorum'
        ).serviceQueueDefinition()
        await channel.assertQueue(name, { durable, arguments: queueArguments })
      },
      countConsumers: async () =>
        (await channel.checkQueue(queueName)).consumerCount,
      dispose: async () => {
        await bus.dispose()
        await channel.deleteQueue(queueName)
        await channel.deleteQueue(sentQueueName)
        await channel.deleteQueue(deadLetterQueueName)
      }
    }
  }

  const isFound = async (check: (channel: Channel) => Promise<unknown>) => {
    const checkChannel = await connection.createChannel()
    checkChannel.on('error', () => undefined)
    return check(checkChannel).then(
      () => true,
      () => false
    )
  }

  /**
   * Whether RabbitMQ is a version on which an idle consumer is replaced now and then, in case it was lost
   */
  const replacesIdle = () =>
    connection.connection.serverProperties.version.startsWith('3.')

  const queueExists = async (queueName: string) =>
    isFound(async checkChannel => checkChannel.checkQueue(queueName))

  describe('when the service queue is deleted', () => {
    const sut = createSut('deleted', false)

    beforeAll(async () => {
      await sut.start()
      await channel.deleteQueue(sut.queueName)
      await sut.outlastRetries()
    })

    afterAll(sut.dispose)

    it('should receive once the queue exists, however long that takes', async () => {
      await sut.provision()
      await sut.sendAndReceive('recreated')
      expect(await sut.countConsumers()).toEqual(1)
    })
  })

  describe('when the service queue of a bus that only provisioned before it was initialized is deleted', () => {
    const sut = createSut('provisioned-before', false)

    beforeAll(async () => {
      await sut.bus.provision()
      await sut.start()
      await channel.deleteQueue(sut.queueName)
      await Promise.race([sut.outlastRetries(), sut.restored()])
    })

    afterAll(sut.dispose)

    it('should not declare the queue', async () => {
      expect(await queueExists(sut.queueName)).toEqual(false)
    })

    it('should reject a message sent straight to the queue, rather than wait for one it will not declare', async () => {
      await expect(
        sut.transport.sendToAddress(
          sut.queueName,
          new TestMissingQueueCommand('to-missing-queue')
        )
      ).rejects.toBeInstanceOf(EndpointNotFound)
    })
  })

  // On 3.13, RabbitMQ then neither cancels the consumer nor delivers to it
  describe.each([
    ['', false],
    [' of a bus that provisions at startup', true]
  ])(
    'when the service queue%s is deleted and declared again at once',
    (_name, autoProvision) => {
      const sut = createSut(`replaced-${autoProvision}`, autoProvision)
      const { arguments: queueArguments } = new RabbitMqTopologyDefinition(
        sut.queueName,
        sut.deadLetterQueueName,
        'quorum'
      ).serviceQueueDefinition()

      beforeAll(async () => {
        await sut.start()
        await sut.sendAndReceive('before')
        await Promise.all([
          channel.deleteQueue(sut.queueName),
          channel.assertQueue(sut.queueName, { arguments: queueArguments }),
          channel.bindQueue(sut.queueName, TestMissingQueueCommand.NAME, '')
        ])
      })

      afterAll(sut.dispose)

      it('should receive from the new queue, once', async () => {
        await sut.sendAndReceive('replaced')
        await sut.sendAndReceive('after')
        expect(sut.handled).toEqual(['before', 'replaced', 'after'])
        expect(await sut.countConsumers()).toEqual(1)
      })
    }
  )

  describe('when the service queue is deleted, declared again and deleted again at once', () => {
    const sut = createSut('deleted-twice', false)
    const { arguments: queueArguments } = new RabbitMqTopologyDefinition(
      sut.queueName,
      sut.deadLetterQueueName,
      'quorum'
    ).serviceQueueDefinition()

    beforeAll(async () => {
      await sut.start()
      await sut.sendAndReceive('before')
      await Promise.all([
        channel.deleteQueue(sut.queueName),
        channel.assertQueue(sut.queueName, { arguments: queueArguments })
      ])
      // RabbitMQ 3.13 only loses the consumer once it lists it for the new queue
      while (!(await sut.countConsumers())) {
        await sleep(20)
      }
      const failed = sut.failed(1)
      await channel.deleteQueue(sut.queueName)
      await failed
    })

    afterAll(sut.dispose)

    it('should report the missing queue', () => {
      expect(sut.failures[0]).toMatchObject({ queueName: sut.queueName })
    })

    it('should receive once the queue exists', async () => {
      await sut.provision()
      await sut.sendAndReceive('recreated')
      expect(await sut.countConsumers()).toEqual(1)
    })
  })

  describe('when an idle consumer is replaced while RabbitMQ would refuse to declare the topology', () => {
    const sut = createSut('replaced-refused', true)
    const retryQueueName = `${sut.queueName}-retry-64ms`

    beforeAll(async () => {
      await sut.start()
      // The first send declares the topology again, on its new channel
      await sut.sendAndReceive('before')
      await channel.deleteQueue(retryQueueName)
      await channel.assertQueue(retryQueueName, {
        arguments: { 'x-queue-type': 'classic' }
      })
      if (replacesIdle()) {
        await Promise.race([sut.replaced(), sut.failed(1)])
      }
    })

    afterAll(async () => {
      await sut.dispose()
      await channel.deleteQueue(retryQueueName)
    })

    it('should send and receive, and report nothing', async () => {
      await sut.sendAndReceive('after')
      expect(sut.failures).toEqual([])
      expect(await sut.countConsumers()).toEqual(1)
    })
  })

  describe('when an idle consumer is being replaced', () => {
    let proxy: TcpProxy
    let sut: ReturnType<typeof createSut>

    beforeEach(async () => {
      proxy = new TcpProxy(connectionString)
      await proxy.listen()
      sut = createSut('replacing', false, {
        connectionString: proxy.connectionString
      })
      await sut.start()
    })

    afterEach(async () => {
      proxy.release()
      await sut.dispose()
      await proxy.close()
    })

    /**
     * Waits until RabbitMQ accepts the new consumer, and holds back what it or the bus sends from then on
     */
    const accepted = async (hold: 'requests' | 'replies') => {
      if (replacesIdle()) {
        proxy.holdFrom = { reply: REPLIES.consumerAccepted, hold }
        await proxy.holding()
      }
    }

    it('should handle messages that arrive meanwhile without returning any', async () => {
      await accepted('requests')
      // One for each consumer
      const values = ['first', 'second']
      const arrived = sut.receivedAll(values)
      for (const value of values) {
        channel.publish(
          TestMissingQueueCommand.NAME,
          '',
          Buffer.from(JSON.stringify(new TestMissingQueueCommand(value)))
        )
      }
      // The queue counts a message as delivered while it's still on its way, and RabbitMQ returns it if the cancel gets
      // there first
      await arrived
      proxy.release()
      await sut.sendAndReceive('last')
      expect([...sut.handled].sort()).toEqual(['first', 'last', 'second'])
      expect(sut.returned).toEqual([])
    })

    it('should leave no consumer when it stops', async () => {
      await accepted('replies')
      const stopped = sut.bus.stop()
      proxy.release()
      await stopped
      expect(await sut.countConsumers()).toEqual(0)
    })
  })

  describe('when messages wait in the queue for longer than a check for that takes, because the handler is slow', () => {
    const sut = createSut('slow-handler', false)
    let waitingCount: number

    beforeAll(async () => {
      await sut.start()
      const handling = sut.handling()
      await sut.bus.send(new TestMissingQueueCommand('slow', true))
      await handling
      await sut.bus.send(new TestMissingQueueCommand('waiting'))
      // For several checks, which nothing shows from outside
      await sleep(1_500)
      waitingCount = (await channel.checkQueue(sut.queueName)).messageCount
      sut.release('fail')
      await sut.sendAndReceive('last')
    })

    afterAll(sut.dispose)

    it('should leave them for a bus that has capacity', () => {
      expect(waitingCount).toEqual(1)
    })

    it('should handle each message once', () => {
      expect(sut.handled).toEqual(['slow', 'waiting', 'last'])
    })
  })

  describe('when a bus that provisions at startup reconnects to a broker that lost a retry queue and an exchange', () => {
    const sut = createSut('lost-topology', true)
    const retryQueueName = `${sut.queueName}-retry-64ms`

    beforeAll(async () => {
      await sut.start()
      await channel.deleteQueue(retryQueueName)
      await channel.deleteExchange(TestMissingQueueTask.NAME)
      const restored = sut.restored()
      await closeConnections(sut.queueName)
      await restored
    })

    afterAll(sut.dispose)

    it('should declare them again', async () => {
      expect(await queueExists(retryQueueName)).toEqual(true)
      expect(
        await isFound(async checkChannel =>
          checkChannel.checkExchange(TestMissingQueueTask.NAME)
        )
      ).toEqual(true)
    })
  })

  describe('when the connection is lost while the service queue is missing', () => {
    const sut = createSut('connection-lost', false)

    beforeAll(async () => {
      await sut.start()
      await channel.deleteQueue(sut.queueName)
      await closeConnections(sut.queueName)
      await sut.outlastRetries()
    })

    afterAll(sut.dispose)

    it('should keep sending', async () => {
      await sut.bus.send(new TestMissingQueueCommand('while-missing'))
      expect(await sut.wasSent('while-missing')).toEqual(true)
    })

    it('should report the missing queue', () => {
      const { queueName, error } = sut.failures.at(-1)!
      expect(queueName).toEqual(sut.queueName)
      expect(error.message).toContain(`RabbitMQ queue ${sut.queueName}`)
    })

    it('should not declare the queue', async () => {
      expect(await queueExists(sut.queueName)).toEqual(false)
    })

    it('should receive with a single consumer once the queue exists', async () => {
      await sut.provision()
      await sut.sendAndReceive('recreated')
      expect(await sut.countConsumers()).toEqual(1)
    })
  })

  describe('when the connection of a bus that provisions at startup is lost after its queue was recreated with other arguments', () => {
    const sut = createSut('other-arguments', true, REPLACEABLE)
    let waiting: Promise<unknown>

    beforeAll(async () => {
      await sut.start()
      // Together, so that the bus can't declare the queue in between
      await Promise.all([
        channel.deleteQueue(sut.queueName),
        channel.assertQueue(sut.queueName, {
          arguments: { 'x-max-length': 10 }
        })
      ])
      const disconnected = sut.disconnected()
      await closeConnections(sut.queueName)
      await disconnected
      waiting = sut.bus
        .send(new TestMissingQueueCommand('waiting'))
        .catch((e: unknown) => e)
      await sut.outlastRetries()
    })

    afterAll(sut.dispose)

    it('should reject a message it handles that was waiting to be sent, naming the queue and the fix', async () => {
      const error = await waiting
      expect(error).toBeInstanceOf(RabbitMqTopologyRefused)
      const { message, help } = error as RabbitMqTopologyRefused
      expect(message).toContain(sut.queueName)
      expect(message).toContain('PRECONDITION_FAILED')
      expect(help).toContain('Delete')
    })

    it('should reject a message it handles that is sent later, rather than lose it', async () => {
      await expect(
        sut.bus.send(new TestMissingQueueCommand('while-refused'))
      ).rejects.toBeInstanceOf(RabbitMqTopologyRefused)
      expect(await sut.wasSent('while-refused')).toEqual(false)
    })

    it('should keep sending messages it does not handle', async () => {
      await sut.bus.send(new TestMissingQueueTask('task-while-refused'))
      expect(await sut.wasSent('task-while-refused')).toEqual(true)
    })

    it('should send a message straight to the queue, which is there', async () => {
      await sut.transport.sendToAddress(
        sut.queueName,
        new TestMissingQueueCommand('to-queue')
      )
      expect(await sut.drain(sut.queueName)).toMatchObject([
        { value: 'to-queue' }
      ])
    })

    it('should report why it is not receiving', () => {
      expect(sut.failures.at(-1)!.error.message).toContain(
        'PRECONDITION_FAILED'
      )
    })

    it('should declare the queue, send and receive once the other one is deleted', async () => {
      const restored = sut.restored()
      await channel.deleteQueue(sut.queueName)
      await restored
      await sut.sendAndReceive('declared')
      expect(await sut.countConsumers()).toEqual(1)
    })
  })

  describe('when a bus that provisions at startup keeps its connection while its queue is recreated with other arguments', () => {
    const sut = createSut('connection-kept', true, REPLACEABLE)

    beforeAll(async () => {
      await sut.start()
      await Promise.all([
        channel.deleteQueue(sut.queueName),
        channel.assertQueue(sut.queueName, {
          arguments: { 'x-max-length': 10 }
        })
      ])
      await sut.outlastRetries()
    })

    afterAll(sut.dispose)

    it('should reject a message it handles, rather than lose it', async () => {
      await expect(
        sut.bus.send(new TestMissingQueueCommand('while-refused'))
      ).rejects.toBeInstanceOf(RabbitMqTopologyRefused)
    })
  })

  describe('when a message is retried after its queue was recreated with other arguments', () => {
    const sut = createSut('retried', true, REPLACEABLE)
    let receivedAgain: boolean

    beforeAll(async () => {
      await sut.start()
      const handling = sut.handling()
      await sut.bus.send(new TestMissingQueueCommand('retried', true))
      await handling
      await Promise.all([
        channel.deleteQueue(sut.queueName),
        channel.assertQueue(sut.queueName, {
          arguments: { 'x-max-length': 10 }
        })
      ])
      await sut.outlastRetries()
      receivedAgain = false
      const handledAgain = sut.handling().then(() => (receivedAgain = true))
      sut.release('retry')
      // For longer than the retry's delay
      await sut.outlastRetries()
      expect(receivedAgain).toEqual(false)
      await channel.deleteQueue(sut.queueName)
      await Promise.race([handledAgain, sleep(5_000)])
      sut.release('retry')
    })

    afterAll(sut.dispose)

    it('should keep the message until the queue is declared again, then receive it', () => {
      expect(receivedAgain).toEqual(true)
    })
  })

  describe('when the bus is disposed with messages to retry, after its queue was recreated with other arguments', () => {
    const values = Array.from({ length: HANDLING_COUNT }, (_, i) => `${i}`)

    const disposeWhileRetrying = async (
      sut: ReturnType<typeof createSut>,
      changeDeadLetterQueue: () => Promise<unknown>
    ) => {
      await sut.start()
      const handling = sut.handlingAll(HANDLING_COUNT)
      await Promise.all(
        values.map(async value =>
          sut.bus.send(new TestMissingQueueCommand(value, true))
        )
      )
      await handling
      await changeDeadLetterQueue()
      await Promise.all([
        channel.deleteQueue(sut.queueName),
        channel.assertQueue(sut.queueName, {
          arguments: { 'x-max-length': 1_000 }
        }),
        channel.bindQueue(sut.queueName, sut.queueName, ''),
        channel.bindQueue(sut.queueName, TestMissingQueueCommand.NAME, '')
      ])
      await sut.outlastRetries()
      sut.release('retry')
      await sut.bus.dispose()
    }

    const sorted = (messages: { value: string }[]) =>
      messages.map(({ value }) => value).sort((a, b) => Number(a) - Number(b))

    describe.each([
      ['takes them', async () => undefined],
      ['was deleted', async (queue: string) => channel.deleteQueue(queue)]
    ])('and the dead letter queue %s', (name, changeDeadLetterQueue) => {
      const sut = createSut(
        `disposed-${name.replaceAll(' ', '-')}`,
        true,
        REPLACEABLE,
        HANDLING_COUNT
      )
      let deadLetters: { value: string; failure?: MessageFailure }[]

      beforeAll(async () => {
        await disposeWhileRetrying(sut, async () =>
          changeDeadLetterQueue(sut.deadLetterQueueName)
        )
        deadLetters = await sut.drain(sut.deadLetterQueueName)
      })

      afterAll(sut.dispose)

      it('should dead-letter every message once', () => {
        expect(sorted(deadLetters)).toEqual(values)
      })

      it('should say in the failure why they were not retried', () => {
        expect(deadLetters[0].failure).toMatchObject({
          failedAttempts: 1,
          endpoint: sut.queueName,
          error: { name: 'RabbitMqTopologyRefused' }
        })
        const { message } = deadLetters[0].failure!.error
        expect(message).toContain('The bus stopped')
        expect(message).toContain('PRECONDITION_FAILED')
      })
    })

    describe('and the dead letter queue is full', () => {
      const sut = createSut('disposed-full', true, REPLACEABLE, HANDLING_COUNT)

      beforeAll(async () => {
        await disposeWhileRetrying(sut, async () => {
          await channel.deleteQueue(sut.deadLetterQueueName)
          await channel.assertQueue(sut.deadLetterQueueName, {
            arguments: { 'x-max-length': 0, 'x-overflow': 'reject-publish' }
          })
        })
      })

      afterAll(sut.dispose)

      it('should keep every message in a retry queue, to be dead-lettered later', async () => {
        const messages = await sut.drain(`${sut.queueName}-retry-1073741824ms`)
        expect(sorted(messages)).toEqual(values)
        expect(messages[0].failure).toMatchObject({ failedAttempts: 1 })
      })
    })
  })

  describe('when RabbitMQ is slow to answer while the bus is disposed with a message to retry and one it has not read, after its queues were deleted', () => {
    let proxy: TcpProxy
    let sut: ReturnType<typeof createSut>
    let disposed: Promise<void>

    beforeEach(async () => {
      proxy = new TcpProxy(connectionString)
      await proxy.listen()
      sut = createSut('disposed-slowly', true, {
        ...REPLACEABLE,
        connectionString: proxy.connectionString
      })
      await sut.start()
      const handling = sut.handling()
      await sut.bus.send(new TestMissingQueueCommand('handled', true))
      await handling
      // The one worker is busy, so what comes from another queue isn't read
      const restored = sut.restored()
      await channel.deleteQueue(sut.queueName)
      await restored
      await sut.bus.send(new TestMissingQueueCommand('unread'))
      await sut.allDelivered()
      await channel.deleteQueue(sut.deadLetterQueueName)
      await Promise.all([
        channel.deleteQueue(sut.queueName),
        channel.assertQueue(sut.queueName, {
          arguments: { 'x-max-length': 10 }
        })
      ])
      await sut.outlastRetries()
      const waiting = sut.waitingForCopy()
      proxy.holdReplies = true
      sut.release('retry')
      disposed = sut.bus.dispose()
      // Without the wait, it's disposed first
      await Promise.race([waiting, disposed])
    })

    afterEach(async () => {
      proxy.release()
      await sut.dispose()
      await proxy.close()
    })

    it('should wait for the answer, then dead-letter both', async () => {
      proxy.release()
      await disposed
      await channel.assertQueue(sut.deadLetterQueueName, {
        arguments: { 'x-queue-type': REPLACEABLE.queueType }
      })
      await expect(sut.drainAll(sut.deadLetterQueueName, 2)).resolves.toEqual([
        'handled',
        'unread'
      ])
      expect(sut.lost).toEqual([])
    })

    it('should log which messages may be lost if the time to close is up first', async () => {
      await sut.transport.dispose({ signal: AbortSignal.abort() })
      await disposed
      expect(sut.lost).toMatchObject([
        { messageId: expect.any(String) },
        { messageId: expect.any(String) }
      ])
    })
  })

  describe('when the bus is disposed with a message it has not read, after the queue of the message was deleted and replaced', () => {
    let proxy: TcpProxy
    let sut: ReturnType<typeof createSut>

    beforeEach(async () => {
      proxy = new TcpProxy(connectionString)
      await proxy.listen()
      sut = createSut('unread-slowly', true, {
        connectionString: proxy.connectionString
      })
      const replaceQueue = async () => {
        const restored = sut.restored()
        await channel.deleteQueue(sut.queueName)
        await restored
      }
      await sut.start()
      const handling = sut.handling()
      await sut.bus.send(new TestMissingQueueCommand('handled', true))
      await handling
      // The one worker is busy, so what comes from another queue isn't read
      await replaceQueue()
      await sut.bus.send(new TestMissingQueueCommand('unread'))
      await sut.allDelivered()
      await replaceQueue()
    })

    afterEach(async () => {
      proxy.refuseConnections = false
      proxy.release()
      await sut.dispose()
      await proxy.close()
    })

    describe('and RabbitMQ is slow to answer', () => {
      beforeEach(async () => {
        const waiting = sut.waitingForCopy()
        proxy.holdReplies = true
        const disposed = sut.bus.dispose()
        sut.release('complete')
        // Without the wait, it's disposed first
        await Promise.race([waiting, disposed])
        proxy.release()
        await disposed
      })

      it('should put the message in the new queue', async () => {
        await expect(sut.drainAll(sut.queueName, 1)).resolves.toEqual([
          'unread'
        ])
        expect(sut.lost).toEqual([])
      })
    })

    describe('and it gave up on reconnecting, with another to retry', () => {
      beforeEach(async () => {
        const gaveUp = sut.gaveUp()
        proxy.refuseConnections = true
        proxy.drop()
        await gaveUp
        const disposed = sut.bus.dispose()
        sut.release('retry')
        await disposed
      })

      it('should log that both may be lost, and not that RabbitMQ delivers them again', () => {
        expect(sut.lost).toMatchObject([
          { messageId: expect.any(String) },
          { messageId: expect.any(String) }
        ])
        expect(sut.leftToBroker).toEqual([])
      })
    })
  })

  describe('when the queue of a bus that provisions at startup is deleted and its permission to declare it revoked', () => {
    const user = 'bus-rabbitmq-missing-forbidden-test'
    const url = new URL(connectionString)
    url.username = user
    url.password = user
    const sut = createSut('forbidden', true, {
      connectionString: url.toString()
    })

    beforeAll(async () => {
      await createUser(user)
      await sut.start()
      await setPermissions(user, { configure: '^$' })
      await channel.deleteQueue(sut.queueName)
      await closeConnections(sut.queueName)
      await sut.outlastRetries()
    })

    afterAll(async () => {
      await sut.dispose()
      await deleteUser(user)
    })

    it('should reject a message it handles, naming the queue and the fix', async () => {
      const error = await sut.bus
        .send(new TestMissingQueueCommand('while-refused'))
        .catch((e: unknown) => e)
      expect(error).toBeInstanceOf(RabbitMqTopologyRefused)
      const { message, help } = error as RabbitMqTopologyRefused
      expect(message).toContain(sut.queueName)
      expect(help).toContain('configure')
    })

    it('should keep sending messages it does not handle', async () => {
      await sut.bus.send(new TestMissingQueueTask('task-while-refused'))
      expect(await sut.wasSent('task-while-refused')).toEqual(true)
    })

    it('should send and receive once the permission is back', async () => {
      const restored = sut.restored()
      await setPermissions(user)
      await restored
      await sut.sendAndReceive('declared')
    })
  })

  describe.each([
    ['without provisioning at startup', false],
    ['when it provisions at startup', true]
  ])(
    'when the bus stops with messages that were not read, %s',
    (_name, autoProvision) => {
      const handled = Array.from({ length: HANDLING_COUNT }, (_, i) => `${i}`)
      const unread = handled.map(value => `unread-${value}`)

      /**
       * Has every worker hold a message while the queue is replaced, so that what comes from the new queue isn't read
       */
      const holdUnread = async (sut: ReturnType<typeof createSut>) => {
        await sut.start()
        const handling = sut.handlingAll(HANDLING_COUNT)
        await Promise.all(
          handled.map(async value =>
            sut.bus.send(new TestMissingQueueCommand(value, true))
          )
        )
        await handling
        await replaceQueue(sut)
        await Promise.all(
          unread.map(async value =>
            sut.bus.send(new TestMissingQueueCommand(value))
          )
        )
        await sut.allDelivered()
      }

      const replaceQueue = async (sut: ReturnType<typeof createSut>) => {
        const restored = sut.restored()
        const noticed = sut.failed(1)
        await channel.deleteQueue(sut.queueName)
        if (!autoProvision) {
          // RabbitMQ 3.13 doesn't tell a consumer if a quorum queue is there again within a few milliseconds
          await noticed
          await sut.provision()
        }
        await restored
      }

      const stop = async (sut: ReturnType<typeof createSut>) => {
        const stopping = sut.bus.stop()
        sut.release('retry')
        await stopping
        await sut.bus.dispose()
      }

      describe('and their queue was deleted and is there again', () => {
        const sut = createSut(
          `unread-replaced-${autoProvision}`,
          autoProvision,
          {},
          HANDLING_COUNT
        )

        beforeAll(async () => {
          await holdUnread(sut)
          await replaceQueue(sut)
          await stop(sut)
        })

        afterAll(sut.dispose)

        it('should put every message in the new queue', async () => {
          await expect(
            sut.drainAll(sut.queueName, 2 * HANDLING_COUNT)
          ).resolves.toEqual([...handled, ...unread].sort())
        })
      })

      describe('and their queue was deleted and is there again, and the connection was lost', () => {
        const sut = createSut(
          `unread-disconnected-${autoProvision}`,
          autoProvision,
          {},
          HANDLING_COUNT
        )

        beforeAll(async () => {
          await holdUnread(sut)
          await replaceQueue(sut)
          const restored = sut.restored()
          await closeConnections(sut.queueName)
          await restored
          await stop(sut)
        })

        afterAll(sut.dispose)

        it('should put every message in the new queue', async () => {
          await expect(
            sut.drainAll(sut.queueName, 2 * HANDLING_COUNT)
          ).resolves.toEqual([...handled, ...unread].sort())
        })
      })

      describe('and their queue is still missing', () => {
        const sut = createSut(
          `unread-missing-${autoProvision}`,
          autoProvision,
          autoProvision ? REPLACEABLE : {},
          HANDLING_COUNT
        )

        beforeAll(async () => {
          await holdUnread(sut)
          await channel.deleteQueue(sut.queueName)
          if (autoProvision) {
            // Or the bus would declare it again
            await channel.assertQueue(sut.queueName, {
              arguments: { 'x-max-length': 1_000 }
            })
          }
          await sut.failed(1)
          await stop(sut)
        })

        afterAll(sut.dispose)

        it('should dead-letter every message', async () => {
          await expect(
            sut.drainAll(sut.deadLetterQueueName, 2 * HANDLING_COUNT)
          ).resolves.toEqual([...handled, ...unread].sort())
        })
      })
    }
  )

  describe('when RabbitMQ refuses the consumer while a message from the deleted queue is being handled', () => {
    const sut = createSut('refused-while-handling', false, REPLACEABLE)

    beforeAll(async () => {
      await sut.start()
      const handling = sut.handling()
      await sut.bus.send(new TestMissingQueueCommand('dead-letter', true))
      await handling
      await Promise.all([
        channel.deleteQueue(sut.queueName),
        channel.assertQueue(sut.queueName),
        channel.consume(sut.queueName, () => undefined, {
          consumerTag: 'exclusive-while-handling',
          exclusive: true
        })
      ])
      await sut.outlastRetries()
      sut.release('fail')
    })

    afterAll(async () => {
      await channel.cancel('exclusive-while-handling')
      await sut.dispose()
    })

    it('should still dead-letter the message', async () => {
      await expect(sut.nextDeadLetter()).resolves.toContain('dead-letter')
    })
  })

  describe('when RabbitMQ refuses the consumer of a queue that is there again, while a message from the deleted one is being handled', () => {
    const consumerTag = 'exclusive-while-retrying'
    const sut = createSut('refused-while-retrying', false, REPLACEABLE)
    const delivered = new EventEmitter()

    beforeAll(async () => {
      await sut.start()
      const handling = sut.handling()
      await sut.bus.send(new TestMissingQueueCommand('retried', true))
      await handling
      await Promise.all([
        channel.deleteQueue(sut.queueName),
        channel.assertQueue(sut.queueName),
        // Before the bus does, since an exclusive consumer has to be the first
        channel.consume(
          sut.queueName,
          message => delivered.emit('message', message?.content.toString()),
          { consumerTag, exclusive: true }
        ),
        channel.bindQueue(sut.queueName, sut.queueName, '')
      ])
      await sut.outlastRetries()
    })

    afterAll(async () => {
      await channel.cancel(consumerTag)
      await sut.dispose()
    })

    it('should still return the message to the queue to be retried', async () => {
      const returned = once(delivered, 'message')
      sut.release('retry')
      expect((await returned)[0]).toContain('retried')
    })
  })

  describe('when the queue of a bus that does not provision at startup is deleted again, before RabbitMQ accepted a consumer', () => {
    const consumerTag = 'exclusive-before-deleted-again'
    const sut = createSut('deleted-again', false, REPLACEABLE)
    let receivedAgain = false

    beforeAll(async () => {
      await sut.start()
      const handling = sut.handling()
      await sut.bus.send(new TestMissingQueueCommand('deleted-again', true))
      await handling
      await Promise.all([
        channel.deleteQueue(sut.queueName),
        channel.assertQueue(sut.queueName),
        channel.consume(sut.queueName, () => undefined, {
          consumerTag,
          exclusive: true
        })
      ])
      await sut.outlastRetries()
      await channel.deleteQueue(sut.queueName)
      await sut.outlastRetries()
      const handledAgain = sut.handling().then(() => (receivedAgain = true))
      sut.release('retry')
      // For longer than the retry's delay
      await sut.outlastRetries()
      await sut.provision()
      await Promise.race([handledAgain, sleep(BINDING_TIME_MS + 5_000)])
      sut.release('retry')
    })

    afterAll(sut.dispose)

    it('should keep a retry until the queue exists, then receive it', () => {
      expect(receivedAgain).toEqual(true)
    })
  })

  describe.each(['classic', 'quorum'] as const)(
    'when the deleted %s queue of a bus that does not provision at startup is declared some time before it is bound',
    queueType => {
      /**
       * Binds the queue, once retries with their usual delay of a few milliseconds would have fallen due
       */
      const bindLater = async (sut: ReturnType<typeof createSut>) => {
        await sleep(500)
        await sut.provision()
      }

      describe('and messages are retried before it is', () => {
        const sut = createSut(`unbound-${queueType}`, false, { queueType })

        const completeNext = async () => {
          await sut.handling()
          sut.release('complete')
        }

        beforeAll(async () => {
          await sut.start()
          const handling = sut.handling()
          await sut.bus.send(new TestMissingQueueCommand('held', true))
          await handling
          await channel.deleteQueue(sut.queueName)
          await sut.failed(1)
          sut.release('retry')
          await sut.failed(1)
          const restored = sut.restored()
          await sut.declareUnbound()
          await restored
          const handlingNew = sut.handling()
          channel.sendToQueue(
            sut.queueName,
            Buffer.from(
              JSON.stringify(new TestMissingQueueCommand('unbound', true))
            )
          )
          await handlingNew
          const retried = completeNext().then(completeNext)
          sut.release('retry')
          await bindLater(sut)
          await retried
        })

        afterAll(sut.dispose)

        it('should receive the retry that it held while the queue was missing, and the one it made since', () => {
          expect([...sut.handled].sort()).toEqual([
            'held',
            'held',
            'unbound',
            'unbound'
          ])
        })
      })

      describe('and the bus stops before it is, with a message that was not read', () => {
        const sut = createSut(`unbound-unread-${queueType}`, false, {
          queueType
        })

        beforeAll(async () => {
          await sut.start()
          const handling = sut.handling()
          await sut.bus.send(new TestMissingQueueCommand('handled', true))
          await handling
          const missing = sut.failed(1)
          await channel.deleteQueue(sut.queueName)
          await missing
          const replaced = sut.restored()
          await sut.provision()
          await replaced
          // The handler still holds the first, so this one isn't read
          await sut.bus.send(new TestMissingQueueCommand('unread'))
          await sut.allDelivered()
          const missingAgain = sut.failed(1)
          await channel.deleteQueue(sut.queueName)
          await missingAgain
          const restored = sut.restored()
          await sut.declareUnbound()
          await restored
          const stopping = sut.bus.stop()
          sut.release('retry')
          await stopping
          await sut.bus.dispose()
          await bindLater(sut)
        })

        afterAll(sut.dispose)

        it('should put both messages in the new queue', async () => {
          await expect(sut.drainAll(sut.queueName, 2)).resolves.toEqual([
            'handled',
            'unread'
          ])
        })
      })
    }
  )

  describe('when the connection returns after the queue does, while the bus waits to try again', () => {
    const sut = createSut('long-wait', false, {
      // The second attempt is made after 50 ms, and the third 10 s after that
      connectionRecovery: { initialDelay: 50, factor: 200, maxDelay: 60_000 }
    })
    let tookMs: number

    beforeAll(async () => {
      await sut.start()
      await channel.deleteQueue(sut.queueName)
      await sut.failed(2)
      await sut.provision()
      const disconnected = sut.disconnected()
      const restored = sut.restored()
      await closeConnections(sut.queueName)
      await disconnected
      const lostAt = Date.now()
      await restored
      tookMs = Date.now() - lostAt
    })

    afterAll(sut.dispose)

    it('should receive again straight away', () => {
      expect(tookMs).toBeLessThan(3_000)
    })
  })

  describe('when RabbitMQ refuses the consumer after the connection is lost', () => {
    const sut = createSut('refused', false, REPLACEABLE)

    beforeAll(async () => {
      await sut.start()
      // Together, so that the bus can't consume in between, since an exclusive consumer has to be the first
      await Promise.all([
        channel.deleteQueue(sut.queueName),
        channel.assertQueue(sut.queueName),
        channel.consume(sut.queueName, () => undefined, {
          consumerTag: 'exclusive',
          exclusive: true
        })
      ])
      await closeConnections(sut.queueName)
      await sut.outlastRetries()
    })

    afterAll(sut.dispose)

    it('should keep sending', async () => {
      await sut.bus.send(new TestMissingQueueCommand('while-refused'))
      expect(await sut.wasSent('while-refused')).toEqual(true)
    })

    it('should receive once RabbitMQ accepts the consumer', async () => {
      await channel.cancel('exclusive')
      await channel.deleteQueue(sut.queueName)
      await sut.provision()
      await sut.sendAndReceive('accepted')
      expect(await sut.countConsumers()).toEqual(1)
    })
  })
})
