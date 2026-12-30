import { Logger } from '@node-ts/bus-core'
import { runUntilKilled, UnreliableServer } from '@node-ts/bus-test'
import { join } from 'node:path'
import { Mock } from 'typemoq'
import { MongodbPersistence } from './mongodb-persistence'

const connectionUrl =
  process.env.MONGODB_URL ||
  'mongodb://localhost:27017/workflows?directConnection=true'
const { hostname, port } = new URL(connectionUrl)

jest.setTimeout(30_000)

describe('MongodbPersistence', () => {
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
      'should end the process of a persistence that is disposed while the driver connects for its %s',
      async connectsFor => {
        server.mode = 'up'
        const url = new URL(proxiedUrl)
        // How long until the driver connects to measure its latency
        url.searchParams.set('heartbeatFrequencyMS', '500')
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
})
