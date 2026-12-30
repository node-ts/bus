import {
  Bus,
  BusHealth,
  BusInstance,
  handlerFor,
  Logger,
  sleep
} from '@node-ts/bus-core'
import { ChannelModel, connect } from 'amqplib'
import { randomUUID } from 'node:crypto'
import { Mock } from 'typemoq'
import { RabbitMqTransport } from './rabbitmq-transport'
import { RabbitMqTransportConfiguration } from './rabbitmq-transport-configuration'
import {
  closeConnections,
  createUser,
  deleteUser,
  messageTypes,
  TcpProxy,
  TestMissingQueueCommand
} from './test'

const connectionString =
  process.env.RABBITMQ_URL || 'amqp://guest:guest@0.0.0.0'

jest.setTimeout(60_000)

describe('RabbitMqTransport health', () => {
  // Its password too
  const user = `health-${randomUUID()}`
  const url = new URL(connectionString)
  url.username = user
  url.password = user

  let admin: ChannelModel
  let sut: BusInstance
  let queueName: string

  const build = (
    configuration: Partial<RabbitMqTransportConfiguration> = {},
    provisions = true
  ) => {
    queueName = `@node-ts/bus-rabbitmq-health-${randomUUID()}`
    const configured = Bus.configure()
      .withTransport(
        new RabbitMqTransport({
          queueName,
          deadLetterQueueName: `${queueName}-dead-letter`,
          queueType: 'classic',
          connectionString: url.toString(),
          ...configuration
        })
      )
      .withLogger(() => Mock.ofType<Logger>().object)
      .withMessageTypes(messageTypes)
      .withHandler(handlerFor(TestMissingQueueCommand, () => undefined))
      .withResourceVerification(false)
    sut = (provisions ? configured.withAutoProvision() : configured).build()
  }

  const start = async () => {
    await sut.initialize()
    await sut.start()
  }

  const until = async (
    isExpected: (health: BusHealth) => boolean
  ): Promise<BusHealth> => {
    while (!isExpected(sut.health())) {
      await sleep(20)
    }
    return sut.health()
  }

  beforeAll(async () => {
    await createUser(user)
    admin = await connect(connectionString)
  })

  afterEach(async () => {
    await sut.dispose()
    const channel = await admin.createChannel()
    await channel.deleteQueue(queueName)
    await channel.deleteQueue(`${queueName}-dead-letter`)
    await channel.close()
  })

  afterAll(async () => {
    await deleteUser(user)
    await admin.close()
  })

  /**
   * Checks what everything that asks for the health can see
   */
  const expectNothingConfidential = (health: BusHealth) => {
    const shown = JSON.stringify(health)
    expect(
      [user, queueName, url.hostname, TestMissingQueueCommand.NAME].filter(
        text => shown.includes(text)
      )
    ).toEqual([])
  }

  describe('when the queue does not exist', () => {
    it('should not be ready until it does', async () => {
      build({ connectionRecovery: { maxDelay: 200 } }, false)
      await start()
      const outage = await until(
        ({ transport }) => !!transport.reason?.includes('does not exist')
      )
      expect(outage).toMatchObject({
        live: true,
        ready: false,
        transport: {
          status: 'down',
          reason: 'The queue does not exist'
        }
      })
      expectNothingConfidential(outage)

      const channel = await admin.createChannel()
      await channel.assertQueue(queueName)
      await channel.close()
      await until(({ ready, status }) => ready && status === 'healthy')
    })
  })

  describe('when the queue is deleted while the bus is started', () => {
    it('should be unhealthy until it is back, and stay ready', async () => {
      build({ connectionRecovery: { maxDelay: 200 } }, false)
      const channel = await admin.createChannel()
      await channel.assertQueue(queueName)
      await start()
      await until(({ ready }) => ready)
      await channel.deleteQueue(queueName)
      const outage = await until(({ status }) => status === 'unhealthy')
      expect(outage).toMatchObject({
        live: true,
        ready: true,
        transport: { status: 'down', reason: 'The queue does not exist' }
      })
      expectNothingConfidential(outage)
      await channel.assertQueue(queueName)
      await channel.close()
      await until(({ status }) => status === 'healthy')
    })
  })

  describe('when the connection is lost and may not be recovered', () => {
    it('should not be live or ready', async () => {
      build({ connectionRecovery: { enabled: false } })
      await start()
      expect(sut.health()).toMatchObject({ status: 'healthy', ready: true })
      await closeConnections(queueName)
      const failed = await until(({ live }) => !live)
      expect(failed).toMatchObject({
        ready: false,
        status: 'unhealthy',
        transport: {
          status: 'failed',
          reason: 'Gave up on the connection to RabbitMQ'
        }
      })
      expectNothingConfidential(failed)
      await sut.dispose()
      expect(sut.health().live).toEqual(true)
    })
  })

  describe('when RabbitMQ stops reading from the connection', () => {
    it('should be unhealthy until it reads again, and be ready at its first probe', async () => {
      const proxy = new TcpProxy(url.toString())
      await proxy.listen()
      build({ connectionString: proxy.connectionString })
      await start()
      proxy.block()
      const blocked = await until(({ status }) => status === 'unhealthy')
      expect(blocked).toMatchObject({
        live: true,
        ready: true,
        transport: { status: 'down' }
      })
      expect(blocked.transport.reason).toContain('low on memory or disk')
      proxy.unblock()
      await until(({ status }) => status === 'healthy')
      await sut.dispose()
      await proxy.close()
    })
  })
})
