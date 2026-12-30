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

  describe('when the delivery limit of a queue is read', () => {
    const quorum = { type: 'quorum', effective_policy_definition: {} }
    let server: Server
    let sut: RabbitMqManagementClient
    let status = 200
    let response: object
    let path: string | undefined

    beforeAll(async () => {
      server = createServer((request, answer) => {
        path = request.url
        answer.statusCode = status
        answer.end(JSON.stringify(response))
      })
      await new Promise<void>(resolve =>
        server.listen(0, '127.0.0.1', () => resolve())
      )
      const { port } = server.address() as AddressInfo
      sut = new RabbitMqManagementClient(
        `http://127.0.0.1:${port}`,
        'amqp://localhost/orders%2Fprod'
      )
    })

    afterAll(async () => {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    })

    it.each<[string, string, object, number | undefined]>([
      ['a classic queue', '3.13.7', { type: 'classic' }, Infinity],
      ['a classic queue', '4.1.8', { type: 'classic' }, Infinity],
      ['no limit', '3.13.7', quorum, Infinity],
      [
        'a limit of its own',
        '3.13.7',
        { ...quorum, arguments: { 'x-delivery-limit': 5 } },
        5
      ],
      [
        'a policy that lowers it',
        '3.13.7',
        {
          type: 'quorum',
          arguments: { 'x-delivery-limit': 1_000_000 },
          effective_policy_definition: { 'delivery-limit': 5 }
        },
        5
      ],
      [
        'a policy that would raise it',
        '3.13.7',
        {
          type: 'quorum',
          arguments: { 'x-delivery-limit': 5 },
          effective_policy_definition: { 'delivery-limit': 1_000_000 }
        },
        5
      ],
      [
        'only a policy',
        '3.13.7',
        {
          type: 'quorum',
          effective_policy_definition: { 'delivery-limit': 1_000_000 }
        },
        1_000_000
      ],
      ['the default', '4.1.8', { ...quorum, delivery_limit: 20 }, 20],
      [
        'the limit that applies, whatever its arguments say',
        '4.3.9',
        {
          ...quorum,
          delivery_limit: 5,
          arguments: { 'x-delivery-limit': 1_000_000 }
        },
        5
      ],
      [
        'no limit',
        '4.1.8',
        { ...quorum, delivery_limit: 'unlimited' },
        Infinity
      ],
      ['nothing known yet', '3.13.7', { type: 'quorum' }, undefined],
      ['nothing known yet', '4.1.8', { type: 'quorum' }, undefined],
      ['a limit that is not known yet', '4.1.8', quorum, undefined]
    ])('should read %s on %s', async (_, version, queue, limit) => {
      response = queue
      expect(await sut.getDeliveryLimit('a queue', version)).toEqual(limit)
      expect(path).toEqual('/api/queues/orders%2Fprod/a%20queue')
    })

    it('should know nothing about a queue the management api does not find', async () => {
      status = 404
      expect(await sut.getDeliveryLimit('a queue', '4.3.9')).toBeUndefined()
    })
  })
})
