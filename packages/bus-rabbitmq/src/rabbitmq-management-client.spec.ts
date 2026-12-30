import { createServer, Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { inspect } from 'node:util'
import { RabbitMqManagementRequestFailed } from './error'
import {
  RabbitMqManagementClient,
  resolveManagementSettings
} from './rabbitmq-management-client'

const basic = (credentials: string) =>
  `Basic ${Buffer.from(credentials).toString('base64')}`

describe('resolveManagementSettings', () => {
  describe('when the management url has no user', () => {
    const settings = resolveManagementSettings(
      'http://rabbitmq:15672/',
      'amqp://deployer:p%40ss@rabbitmq:5672/orders%2Fprod'
    )

    it('should use the user and vhost of the connection string', () => {
      expect(settings).toEqual({
        baseUrl: 'http://rabbitmq:15672',
        authorization: basic('deployer:p@ss'),
        vhost: 'orders/prod'
      })
    })
  })

  describe('when the management url has a user of its own', () => {
    const settings = resolveManagementSettings(
      'https://admin:secret@rabbitmq.example.com/rabbitmq/',
      'amqp://app:app@rabbitmq'
    )

    it('should use it, and leave it out of the url', () => {
      expect(settings).toEqual({
        baseUrl: 'https://rabbitmq.example.com/rabbitmq',
        authorization: basic('admin:secret'),
        vhost: '/'
      })
    })
  })

  describe('when neither has a user', () => {
    const settings = resolveManagementSettings(
      'http://127.0.0.1:15672',
      'amqp://localhost/'
    )

    it('should default to guest on the default vhost, as amqplib does', () => {
      expect(settings).toEqual({
        baseUrl: 'http://127.0.0.1:15672',
        authorization: basic('guest:guest'),
        vhost: '/'
      })
    })
  })
})

describe('RabbitMqManagementClient', () => {
  describe('when the management url is invalid', () => {
    it('should not have it on the error, since it can have a password', () => {
      let error: unknown
      try {
        new RabbitMqManagementClient(
          'http://admin:secret#1@rabbitmq:15672',
          'amqp://rabbitmq'
        )
      } catch (caught) {
        error = caught
      }
      expect(error).toMatchObject({ code: 'ERR_INVALID_URL' })
      expect(inspect(error, { showHidden: true })).not.toContain('secret')
    })
  })

  describe('when the management api accepts a request but never responds', () => {
    let server: Server
    let error: unknown

    beforeAll(async () => {
      server = createServer(() => undefined)
      await new Promise<void>(resolve =>
        server.listen(0, '127.0.0.1', () => resolve())
      )
      const { port } = server.address() as AddressInfo
      const sut = new RabbitMqManagementClient(
        `http://127.0.0.1:${port}`,
        'amqp://localhost',
        50
      )
      error = await sut.getQueueBindings('orders').catch((e: unknown) => e)
    })

    afterAll(async () => {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    })

    it('should time out, rather than wait forever', () => {
      expect(error).toBeInstanceOf(RabbitMqManagementRequestFailed)
      expect((error as Error).message).toContain('timeout')
    })
  })
})
