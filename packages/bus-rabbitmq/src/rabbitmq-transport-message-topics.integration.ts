import { messageTopicTests } from '@node-ts/bus-test'
import { connect } from 'amqplib'
import { RabbitMqTransport } from './rabbitmq-transport'

const connectionString =
  process.env.RABBITMQ_URL || 'amqp://guest:guest@0.0.0.0'
const queueName = '@node-ts/bus-rabbitmq-message-topics-test'
const deadLetterQueueName = `${queueName}-dead-letter`

describe('RabbitMqTransport', () => {
  afterAll(async () => {
    const connection = await connect(connectionString)
    const channel = await connection.createChannel()
    await channel.deleteQueue(queueName)
    await channel.deleteQueue(deadLetterQueueName)
    await connection.close()
  })

  messageTopicTests(
    () =>
      new RabbitMqTransport({
        queueName,
        deadLetterQueueName,
        connectionString
      })
  )
})
