import { Bus, BusInstance, handlerFor, Logger } from '@node-ts/bus-core'
import { Channel, ChannelModel, connect } from 'amqplib'
import { EventEmitter, once } from 'events'
import { It, Mock } from 'typemoq'
import { RabbitMqTransport } from './rabbitmq-transport'
import { RabbitMqTransportConfiguration } from './rabbitmq-transport-configuration'
import { closeConnections, messageTypes, TestCommand } from './test'

const connectionString =
  process.env.RABBITMQ_URL || 'amqp://guest:guest@0.0.0.0'

/**
 * The bus must outlast this many attempts to consume
 */
const MAX_RETRIES = 2

describe('RabbitMqTransport', () => {
  jest.setTimeout(20_000)

  let connection: ChannelModel
  let channel: Channel

  beforeAll(async () => {
    connection = await connect(connectionString)
    channel = await connection.createChannel()
  })

  afterAll(async () => {
    await channel.deleteExchange(TestCommand.NAME)
    await connection.close()
  })

  /**
   * A bus that can lose its queue, and a second queue that gets a copy of everything it sends
   */
  const createSut = (name: string, autoProvision: boolean) => {
    const queueName = `@node-ts/bus-rabbitmq-missing-${name}-test`
    const configuration: RabbitMqTransportConfiguration = {
      queueName,
      deadLetterQueueName: `${queueName}-dead-letter`,
      connectionString,
      connectionRecovery: {
        initialDelay: 20,
        maxDelay: 200,
        maxRetries: MAX_RETRIES
      }
    }
    const sentQueueName = `${queueName}-sent`
    const received = new EventEmitter()
    const events = new EventEmitter()
    const logger = Mock.ofType<Logger>()
    const failures: { queueName: string; error: { message: string } }[] = []
    logger
      .setup(l =>
        l.error(
          It.is<string>(m => m.includes('no messages are being received')),
          It.isAny()
        )
      )
      .callback((_message, context) => {
        failures.push(context)
        events.emit('failure')
      })
    logger
      .setup(l => l.info('RabbitMQ consumer restored', It.isAny()))
      .callback(() => events.emit('restored'))

    const configure = (transport: RabbitMqTransport, busLogger: Logger) =>
      Bus.configure()
        .withMessageTypes(messageTypes)
        .withTransport(transport)
        .withLogger(() => busLogger)
        .withHandler(
          handlerFor(TestCommand, ({ value }) => {
            received.emit(value)
          })
        )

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

    const configured = configure(
      new RabbitMqTransport(configuration),
      logger.object
    )
    const bus: BusInstance = (
      autoProvision ? configured.withAutoProvision() : configured
    ).build()

    return {
      bus,
      failures,
      provision,
      queueName,
      start: async () => {
        await channel.deleteQueue(queueName)
        await provision()
        await channel.assertQueue(sentQueueName)
        await channel.purgeQueue(sentQueueName)
        await channel.bindQueue(sentQueueName, TestCommand.NAME, '')
        await bus.initialize()
        await bus.start()
      },
      /**
       * Resolves once the bus has failed to consume more often than `maxRetries` allows for a lost connection
       */
      outlastRetries: async () => {
        const target = failures.length + MAX_RETRIES + 2
        while (failures.length < target) {
          await once(events, 'failure')
        }
      },
      restored: async () => once(events, 'restored'),
      sendAndReceive: async (value: string) => {
        const handled = once(received, value)
        await bus.send(new TestCommand(value))
        await handled
      },
      /**
       * The number of messages RabbitMQ has routed since the bus started
       */
      countSent: async () =>
        (await channel.checkQueue(sentQueueName)).messageCount,
      countConsumers: async () =>
        (await channel.checkQueue(queueName)).consumerCount,
      dispose: async () => {
        await bus.dispose()
        await channel.deleteQueue(queueName)
        await channel.deleteQueue(sentQueueName)
      }
    }
  }

  const queueExists = async (queueName: string) => {
    const checkChannel = await connection.createChannel()
    checkChannel.on('error', () => undefined)
    return checkChannel.checkQueue(queueName).then(
      () => true,
      () => false
    )
  }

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
      await sut.bus.send(new TestCommand('while-missing'))
      expect(await sut.countSent()).toEqual(1)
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
    const sut = createSut('other-arguments', true)

    beforeAll(async () => {
      await sut.start()
      // Together, so that the bus can't declare the queue in between
      await Promise.all([
        channel.deleteQueue(sut.queueName),
        channel.assertQueue(sut.queueName, {
          arguments: { 'x-max-length': 10 }
        })
      ])
      await closeConnections(sut.queueName)
      await sut.outlastRetries()
    })

    afterAll(sut.dispose)

    it('should keep sending', async () => {
      await sut.bus.send(new TestCommand('while-refused'))
      expect(await sut.countSent()).toEqual(1)
    })

    it('should report why it is not receiving', () => {
      expect(sut.failures.at(-1)!.error.message).toContain(
        'PRECONDITION_FAILED'
      )
    })

    it('should declare the queue and receive once the other one is deleted', async () => {
      const restored = sut.restored()
      await channel.deleteQueue(sut.queueName)
      await restored
      await sut.sendAndReceive('declared')
      expect(await sut.countConsumers()).toEqual(1)
    })
  })

  describe('when RabbitMQ refuses the consumer after the connection is lost', () => {
    const sut = createSut('refused', false)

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
      await sut.bus.send(new TestCommand('while-refused'))
      expect(await sut.countSent()).toEqual(1)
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
