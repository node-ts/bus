import { runUntilKilled } from '@node-ts/bus-test'
import { Channel, ChannelModel, connect } from 'amqplib'
import { join } from 'node:path'

const connectionString =
  process.env.RABBITMQ_URL || 'amqp://guest:guest@0.0.0.0'
const postgresUrl =
  process.env.POSTGRES_URL ||
  'postgres://postgres:password@localhost:6432/postgres'

describe('RabbitMqTransport interrupt signals', () => {
  jest.setTimeout(30_000)

  const signals = ['SIGINT', 'SIGTERM']
  const queueNameOf = (signal: string) =>
    `@node-ts/bus-rabbitmq-interrupted-${signal}`
  let connection: ChannelModel
  let channel: Channel

  /**
   * @returns how many messages were left in them
   */
  const deleteQueues = async (queueName: string) => {
    const queue = await channel.deleteQueue(queueName)
    const deadLetters = await channel.deleteQueue(`${queueName}-dead-letter`)
    return queue.messageCount + deadLetters.messageCount
  }

  beforeAll(async () => {
    connection = await connect(connectionString)
    channel = await connection.createChannel()
    // Every service gets the command, so queues that an earlier run left behind would too
    await Promise.all(
      signals.map(async signal => deleteQueues(queueNameOf(signal)))
    )
  })

  afterAll(async () => connection.close())

  describe.each(signals)(
    'when a service that also uses Postgres gets %s twice at once while it handles a message',
    signal => {
      let end: number | NodeJS.Signals
      let messagesLeft: number

      beforeAll(async () => {
        end = await runUntilKilled(
          join(__dirname, 'test/interrupted-service.mts'),
          {
            QUEUE_NAME: queueNameOf(signal),
            RABBITMQ_URL: connectionString,
            POSTGRES_URL: postgresUrl,
            SIGNAL: signal
          }
        )
        messagesLeft = await deleteQueues(queueNameOf(signal))
      })

      it('should finish handling it and let the process end by itself', () => {
        expect(end).toEqual(0)
      })

      it('should settle the message', () => {
        expect(messagesLeft).toEqual(0)
      })
    }
  )
})
