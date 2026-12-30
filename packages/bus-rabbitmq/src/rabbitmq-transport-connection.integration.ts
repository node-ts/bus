import { Logger, MessageSerializer } from '@node-ts/bus-core'
import {
  runUntilKilled,
  ServerAddress,
  transportConnectionTests,
  UnreliableServer
} from '@node-ts/bus-test'
import { connect } from 'amqplib'
import { join } from 'node:path'
import { Mock } from 'typemoq'
import { RabbitMqTransport } from './rabbitmq-transport'

const connectionString =
  process.env.RABBITMQ_URL || 'amqp://guest:guest@0.0.0.0'
const { hostname, port } = new URL(connectionString)

const queueName = '@node-ts/bus-rabbitmq-connection-test'
const deadLetterQueueName = `${queueName}-dead-letter`

describe('RabbitMqTransport', () => {
  afterAll(async () => {
    const connection = await connect(connectionString)
    const channel = await connection.createChannel()
    await channel.deleteQueue(queueName)
    await channel.deleteQueue(deadLetterQueueName)
    await connection.close()
  })

  const broker = { host: hostname, port: Number(port || 5672) }

  describe('when it connects, but its channel cannot be opened', () => {
    const server = new UnreliableServer(broker)

    afterAll(async () => server.close())

    it('should reject, and leave no connection open', async () => {
      const address = await server.listen()
      const url = new URL(connectionString)
      url.hostname = address.host
      url.port = String(address.port)
      // The channel that checks the connection uses the only one
      url.searchParams.set('channelMax', '1')
      const sut = new RabbitMqTransport({
        queueName,
        connectionString: url.toString()
      })
      sut.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object,
        messageSerializer: Mock.ofType<MessageSerializer>().object
      })
      await expect(sut.connect({ concurrency: 1 })).rejects.toThrow(
        'No channels left to allocate'
      )
      await server.allClosed()
    })
  })

  describe('when the time to close it is up before RabbitMQ has answered', () => {
    const server = new UnreliableServer(broker)

    afterAll(async () => server.close())

    it('should not keep the process running', async () => {
      const address = await server.listen()
      const url = new URL(connectionString)
      url.hostname = address.host
      url.port = String(address.port)
      const exit = await runUntilKilled(
        join(__dirname, 'test/frozen-service.mts'),
        { QUEUE_NAME: queueName, CONNECTION_STRING: url.toString() },
        child => {
          server.mode = 'frozen'
          child.send('frozen')
        }
      )
      expect(exit).toEqual(0)
    })
  })

  const createTransport = (server: ServerAddress) => {
    const url = new URL(connectionString)
    url.hostname = server.host
    url.port = String(server.port)
    // Otherwise it takes minutes to notice that RabbitMQ stopped answering
    url.searchParams.set('heartbeat', '2')
    return new RabbitMqTransport({
      queueName,
      deadLetterQueueName,
      connectionString: url.toString()
    })
  }

  describe('when it has not connected', () => {
    // The shared tests leave out a transport that has no connectionHealth()
    it('should not know its health', () => {
      expect(createTransport(broker).connectionHealth()).toEqual({
        status: 'unknown'
      })
    })
  })

  transportConnectionTests(broker, createTransport, {
    countsAbandonedDeliveries: true,
    noticesFrozenBroker: true,
    confidential: ['guest']
  })
})
