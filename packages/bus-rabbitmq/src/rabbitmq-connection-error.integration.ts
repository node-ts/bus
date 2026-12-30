import { Bus, Logger } from '@node-ts/bus-core'
import { inspect } from 'node:util'
import { Mock } from 'typemoq'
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

const password = 'not-the-password'
const { hostname, port } = new URL(rabbitMqUrl)

interface ConnectionError extends Error {
  help?: string
}

/**
 * What initializing a bus throws each time, which connects again
 */
const failuresOf = async (
  connectionString: string,
  times = 1
): Promise<ConnectionError[]> => {
  const bus = Bus.configure()
    .withTransport(
      new RabbitMqTransport({
        queueName: '@node-ts/bus-rabbitmq-connection-error-test',
        connectionString
      })
    )
    .withLogger(() => Mock.ofType<Logger>().object)
    .build()
  const errors: ConnectionError[] = []
  try {
    for (let time = 0; time < times; time++) {
      await bus
        .initialize()
        .catch((error: ConnectionError) => errors.push(error))
    }
  } finally {
    await bus.dispose()
  }
  return errors
}

describe('RabbitMQ connection errors', () => {
  describe.each([
    {
      part: 'port',
      // Nothing listens on port 1
      connectionString: urlWith(url => (url.port = '1')),
      address: `${hostname}:1`,
      advice: 'Check its `connectionString` setting',
      // In Jest, amqplib copies the message of the errors of Node.js, which aren't instances of Jest's `Error`
      driverMessage: /^(Error: )?connect ECONNREFUSED \S+:1$/
    },
    {
      part: 'password',
      connectionString: urlWith(url => (url.password = password)),
      address: `${hostname}:${port || 5672}`,
      advice: 'Check its `connectionString` setting',
      driverMessage: /ACCESS_REFUSED/
    },
    {
      part: 'virtual host',
      connectionString: urlWith(url => (url.pathname = '/no-such-vhost')),
      address: `${hostname}:${port || 5672}`,
      advice:
        'Check that the virtual host in its `connectionString` setting exists, and that the user has access to it',
      driverMessage: /^Expected ConnectionOpenOk/
    }
  ])(
    'when the transport cannot connect because of a wrong $part',
    ({ connectionString, address, advice, driverMessage }) => {
      const summary = `RabbitMqTransport can't connect to RabbitMQ at ${address}. ${advice}: `
      let errors: ConnectionError[]

      beforeAll(async () => {
        errors = await failuresOf(connectionString, 2)
      })

      it('should name the transport, the address and the setting once in each error', () => {
        expect(errors).toHaveLength(2)
        for (const { message, stack, help } of errors) {
          expect(message.split(summary)).toEqual([
            '',
            expect.stringMatching(driverMessage)
          ])
          expect(stack).toContain(message)
          expect(help).toContain('`connectionString`')
        }
      })

      it('should not have the password on it', () => {
        for (const error of errors) {
          expect(
            inspect(error, { depth: null, showHidden: true })
          ).not.toContain(password)
        }
      })
    }
  )

  describe.each([
    ['#', `${password}#x`],
    ['# after digits', `123#${password}`],
    ['/ after digits', `123/${password}`],
    ['? after digits', `123?${password}`]
  ])(
    'when the password has an unescaped %s',
    (_character, unescapedPassword) => {
      let error: ConnectionError | undefined

      beforeAll(async () => {
        ;[error] = await failuresOf(
          `amqp://guest:${unescapedPassword}@${hostname}:1`
        )
      })

      it('should say that it has to be percent-encoded', () => {
        expect(error?.message).toMatch(
          "RabbitMqTransport can't connect to RabbitMQ. Check that its `connectionString` setting is a valid URL, with characters such as # and / in the password percent-encoded: "
        )
      })

      it('should not have any of the password on it', () => {
        const text = inspect(error, { depth: null, showHidden: true })
        expect(text).not.toContain(password)
        expect(text).not.toContain('guest:123')
      })
    }
  )

  describe('when the connection string has no scheme', () => {
    it('should name the transport and the setting', async () => {
      expect(await failuresOf('localhost:5672')).toEqual([
        expect.objectContaining({
          message:
            "RabbitMqTransport can't connect to RabbitMQ. Check its `connectionString` setting: Expected amqp: or amqps: as the protocol; got localhost:",
          help: expect.stringContaining('`connectionString`')
        })
      ])
    })
  })
})
