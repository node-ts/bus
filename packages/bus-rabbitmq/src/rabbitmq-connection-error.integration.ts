import { Bus, Logger } from '@node-ts/bus-core'
import { Mock } from 'typemoq'
import { RabbitMqConnectionFailed } from './error'
import { RabbitMqTransport } from './rabbitmq-transport'

const rabbitMqUrl = process.env.RABBITMQ_URL || 'amqp://guest:guest@0.0.0.0'

/**
 * The URL of the test broker with one part of it changed
 */
const urlWith = (change: (url: URL) => void): string => {
  const url = new URL(rabbitMqUrl)
  change(url)
  return url.toString()
}

const failureOf = async (connectionString: string): Promise<unknown> => {
  const bus = Bus.configure()
    .withTransport(
      new RabbitMqTransport({
        queueName: '@node-ts/bus-rabbitmq-connection-failed-test',
        connectionString
      })
    )
    .withLogger(() => Mock.ofType<Logger>().object)
    .build()
  try {
    return await bus.initialize().then(
      () => undefined,
      (error: unknown) => error
    )
  } finally {
    await bus.dispose()
  }
}

describe('RabbitMqConnectionFailed', () => {
  describe('when the transport cannot connect', () => {
    it.each([
      // Nothing listens on port 1
      ['port', urlWith(url => (url.port = '1')), 'ECONNREFUSED'],
      [
        'password',
        urlWith(url => (url.password = 'not-the-password')),
        'ACCESS_REFUSED'
      ],
      [
        'virtual host',
        urlWith(url => (url.pathname = '/no-such-vhost')),
        'ConnectionClose'
      ]
    ])(
      'should name the transport and its setting for a wrong %s',
      async (_part, connectionString, reason) => {
        const { hostname, port } = new URL(connectionString)
        const error = await failureOf(connectionString)
        expect(error).toBeInstanceOf(RabbitMqConnectionFailed)
        expect(error).toMatchObject({
          message: expect.stringContaining(
            `RabbitMqTransport can't connect to RabbitMQ at ${hostname}:${port || 5672}: `
          ),
          help: expect.stringContaining('`connectionString`')
        })
        expect((error as Error).message).toContain(reason)
        expect((error as Error).cause).toBeDefined()
        expect((error as Error).message).not.toContain('not-the-password')
      }
    )

    it('should name them for a connection string without a scheme', async () => {
      expect(await failureOf('localhost:5672')).toMatchObject({
        message: expect.stringContaining(
          "RabbitMqTransport can't connect to RabbitMQ: "
        ),
        help: expect.stringContaining('`connectionString`')
      })
    })
  })
})
