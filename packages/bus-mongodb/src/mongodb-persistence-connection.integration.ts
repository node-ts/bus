import { Logger } from '@node-ts/bus-core'
import { UnreliableServer } from '@node-ts/bus-test'
import { Mock } from 'typemoq'
import { MongodbPersistence } from './mongodb-persistence'

const connectionUrl =
  process.env.MONGODB_URL ||
  'mongodb://localhost:27017/workflows?directConnection=true'
const { hostname, port } = new URL(connectionUrl)

describe('MongodbPersistence', () => {
  describe('when MongoDB stops answering', () => {
    let server: UnreliableServer
    let sut: MongodbPersistence

    beforeAll(async () => {
      server = new UnreliableServer({
        host: hostname,
        port: Number(port || 27017)
      })
      const address = await server.listen()
      const url = new URL(connectionUrl)
      url.hostname = address.host
      url.port = String(address.port)
      sut = new MongodbPersistence({
        connection: url.toString(),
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
  })
})
