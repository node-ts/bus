import {
  Bus,
  BusInstance,
  handlerFor,
  InMemoryQueue,
  Logger
} from '@node-ts/bus-core'
import {
  persistenceConnectionTests,
  runUntilKilled,
  ServerAddress,
  UnreliableServer
} from '@node-ts/bus-test'
import { MongoClient } from 'mongodb'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { AddressInfo, connect, createServer, Server, Socket } from 'node:net'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { Mock } from 'typemoq'
import { messageTypes, TestCommand } from '../test'
import { mongoSession } from './mongo-session'
import { MongodbPersistence } from './mongodb-persistence'

const connectionUrl =
  process.env.MONGODB_URL ||
  'mongodb://localhost:27017/workflows?directConnection=true'
const { hostname, port } = new URL(connectionUrl)

jest.setTimeout(30_000)

const user = `health-${randomUUID()}`
const databaseAddress = { host: hostname, port: Number(port || 27017) }

/**
 * Connects through a server
 */
const urlThrough = (server: ServerAddress) => {
  const url = new URL(connectionUrl)
  url.hostname = server.host
  url.port = String(server.port)
  return url
}

describe('MongodbPersistence', () => {
  describe('when its health is asked for', () => {
    let admin: MongoClient

    beforeAll(async () => {
      admin = await new MongoClient(connectionUrl).connect()
      await admin
        .db('admin')
        .command({ createUser: user, pwd: user, roles: ['root'] })
    })

    afterAll(async () => {
      await admin.db('admin').command({ dropUser: user })
      await admin.db('health_tests').dropDatabase()
      await admin.close()
    })

    const createSut = (server: ServerAddress, client?: MongoClient) => {
      const url = urlThrough(server)
      url.username = user
      url.password = user
      url.searchParams.set('authSource', 'admin')
      const sut = new MongodbPersistence(
        { connection: url.toString(), databaseName: 'health_tests' },
        client
      )
      return sut
    }

    persistenceConnectionTests(databaseAddress, createSut, [
      user,
      'health_tests'
    ])

    it('should go by the driver on a bus that sends no stored messages, even with a client that had connected', async () => {
      const server = new UnreliableServer(databaseAddress)
      const address = await server.listen()
      const url = urlThrough(address)
      // How soon the driver finds that it's back
      url.searchParams.set('heartbeatFrequencyMS', '500')
      const client = await new MongoClient(url.toString()).connect()
      const sut = createSut(address, client)
      sut.prepare({ loggerFactory: () => Mock.ofType<Logger>().object })
      expect(sut.connectionHealth()).toEqual({ status: 'unknown' })

      server.mode = 'down'
      server.drop()
      while (sut.connectionHealth().status === 'unknown') {
        await setTimeout(20)
      }
      const health = sut.connectionHealth()
      expect(health).toMatchObject({
        status: 'down',
        since: expect.any(Date),
        reason: 'No MongoDB server can be written to',
        code: expect.any(String)
      })
      expect(JSON.stringify(health)).not.toContain(address.host)

      server.mode = 'up'
      while (sut.connectionHealth().status === 'down') {
        await setTimeout(20)
      }
      expect(sut.connectionHealth()).toEqual({ status: 'up' })
      await sut.dispose()
      await server.close()
    })
  })

  describe('when MongoDB stops answering', () => {
    let server: UnreliableServer
    let sut: MongodbPersistence
    let proxiedUrl: string

    beforeAll(async () => {
      server = new UnreliableServer({
        host: hostname,
        port: Number(port || 27017)
      })
      const address = await server.listen()
      const url = new URL(connectionUrl)
      url.hostname = address.host
      url.port = String(address.port)
      proxiedUrl = url.toString()
      sut = new MongodbPersistence({
        connection: proxiedUrl,
        databaseName: 'workflows'
      })
      sut.prepare({ loggerFactory: () => Mock.ofType<Logger>().object })
      await sut.initialize({ workflows: [], verifyResources: false })
      server.mode = 'frozen'
    })

    afterAll(async () => server.close())

    it('should reject what waits for an answer once the time to close is up', async () => {
      const waiting = expect(
        sut.removeIncomingMessagesBefore(new Date(0), 1)
      ).rejects.toThrow()
      await sut.dispose({ signal: AbortSignal.abort() })
      await waiting
    })

    it('should end the process of a bus that is disposed while a handler waits for its transaction', async () => {
      server.mode = 'up'
      const exit = await runUntilKilled(
        join(__dirname, 'test/frozen-service.mts'),
        { DATABASE_NAME: 'frozen_service', CONNECTION_STRING: proxiedUrl },
        child => {
          server.mode = 'frozen'
          child.send('frozen')
        }
      )
      expect(exit).toEqual(0)
    })

    it.each(['latency', 'requests', 'transaction'])(
      'should end the process within connectTimeoutMS if it is disposed while the driver connects for its %s',
      async connectsFor => {
        server.mode = 'up'
        const url = new URL(proxiedUrl)
        // How long until the driver connects to measure its latency
        url.searchParams.set('heartbeatFrequencyMS', '500')
        // How long the driver waits for a connection it's making, which it can't close
        url.searchParams.set('connectTimeoutMS', '2000')
        const exit = await runUntilKilled(
          join(__dirname, 'test/connecting-service.mts'),
          {
            DATABASE_NAME: 'connecting_service',
            CONNECTION_STRING: url.toString(),
            CONNECTS_FOR: connectsFor
          },
          child => {
            server.mode = 'frozen'
            child.send('frozen')
          }
        )
        expect(exit).toEqual(0)
      }
    )
  })

  describe('when one of two buses in a process is disposed', () => {
    const NUM_MESSAGES = 8
    const events = new EventEmitter()
    const clients: MongoClient[] = []
    const persistences: MongodbPersistence[] = []
    const buses: BusInstance[] = []
    const sockets: Socket[] = []
    const numHandled = [0, 0]
    let server: Server
    let numSocketsClosed: number

    /**
     * Creates a bus whose handler has a query under way in its transaction for a while
     * @param index 0 for the bus that's disposed, and 1 for the other
     * @param queryMs how long the query takes
     */
    const createBus = async (index: number, queryMs: number) => {
      const databaseName = `two_buses_${index}`
      const client = new MongoClient(connectionUrl)
      clients.push(client)
      const orders = client.db(databaseName).collection('orders')
      await orders.insertOne({})
      const persistence = new MongodbPersistence(
        { connection: connectionUrl, databaseName },
        client
      )
      persistences.push(persistence)
      const bus = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withInterruptSignals([])
        .withTransport(new InMemoryQueue({ receiveTimeoutMs: 100 }))
        .withPersistence(persistence)
        .withOutbox()
        .withAutoProvision()
        .withMessageTypes(messageTypes)
        .withConcurrency(NUM_MESSAGES)
        .withHandler(
          handlerFor(TestCommand, async (_message, _attributes, ctx) => {
            // Counts attempts, so one that fails and is tried again counts twice
            numHandled[index]++
            events.emit(`handling ${index}`)
            await orders
              .find(
                { $where: `sleep(${queryMs}); return true` },
                { session: mongoSession(ctx) }
              )
              .limit(1)
              .toArray()
            events.emit(`handled ${index}`)
          })
        )
        .build()
      await bus.initialize()
      buses.push(bus)
    }

    /**
     * Waits until an event was emitted for every message
     */
    const waitFor = async (event: string) =>
      new Promise<void>(resolve => {
        let numLeft = NUM_MESSAGES
        events.on(event, () => {
          if (--numLeft === 0) {
            resolve()
          }
        })
      })

    beforeAll(async () => {
      server = createServer(socket => socket.resume())
      await once(server.listen(0, '127.0.0.1'), 'listening')
      const { port } = server.address() as AddressInfo
      await createBus(0, 10)
      await createBus(1, 1_500)
      // Something else in the process connects at the same moment as the driver
      clients[0].on('connectionCreated', () =>
        sockets.push(connect(port, '127.0.0.1'))
      )
      // At once, so that both drivers open connections together
      await Promise.all(
        Array.from({ length: NUM_MESSAGES }, async () =>
          Promise.all(
            persistences.map(async persistence =>
              persistence.removeIncomingMessagesBefore(new Date(0), 1)
            )
          )
        )
      )
      await Promise.all(buses.map(async bus => bus.start()))

      const firstHandled = waitFor('handled 0')
      const secondHandling = waitFor('handling 1')
      const secondHandled = waitFor('handled 1')
      for (let i = 0; i < NUM_MESSAGES; i++) {
        await Promise.all(
          buses.map(async bus => bus.send(new TestCommand('a')))
        )
      }
      await Promise.all([firstHandled, secondHandling])
      await buses[0].dispose()
      numSocketsClosed = sockets.filter(({ destroyed }) => destroyed).length
      await secondHandled
      await buses[1].dispose()
    })

    afterAll(async () => {
      sockets.forEach(socket => socket.destroy())
      server.close()
      for (const index of [0, 1]) {
        const client = new MongoClient(connectionUrl)
        await client.db(`two_buses_${index}`).dropDatabase()
        await client.close()
      }
    })

    it('should not interrupt the handlers of the other', () => {
      expect(numHandled).toEqual([NUM_MESSAGES, NUM_MESSAGES])
    })

    it('should leave a socket of something else open', () => {
      expect(sockets.length).toBeGreaterThan(0)
      expect(numSocketsClosed).toEqual(0)
    })
  })
})
