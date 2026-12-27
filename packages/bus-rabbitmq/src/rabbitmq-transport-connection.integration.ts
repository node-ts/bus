import { transportConnectionTests } from '@node-ts/bus-test'
import { connect } from 'amqplib'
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

  transportConnectionTests(
    { host: hostname, port: Number(port || 5672) },
    server => {
      const url = new URL(connectionString)
      url.hostname = server.host
      url.port = String(server.port)
      return new RabbitMqTransport({
        queueName,
        deadLetterQueueName,
        connectionString: url.toString()
      })
    }
  )
})
