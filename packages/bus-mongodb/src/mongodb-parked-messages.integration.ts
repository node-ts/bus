import {
  Logger,
  OutgoingMessage,
  ParkedOutgoingMessage,
  Persistence
} from '@node-ts/bus-core'
import { MongoClient } from 'mongodb'
import { Mock } from 'typemoq'
import { MongodbPersistence } from './mongodb-persistence'

const configuration = {
  connection:
    process.env.MONGODB_URL ||
    'mongodb://localhost:27017/workflows?directConnection=true',
  databaseName: 'parked_messages'
}

const createMessage = (id: string, dueAt: Date): OutgoingMessage => ({
  id,
  kind: 'send',
  message: { $name: 'test/parked', $version: 0 },
  attributes: { messageId: id, attributes: {}, stickyAttributes: {} },
  headers: {},
  dueAt
})

const createSut = (
  connection = configuration.connection
): Required<Persistence> => {
  const persistence: Persistence = new MongodbPersistence({
    ...configuration,
    connection
  })
  persistence.prepare({ loggerFactory: () => Mock.ofType<Logger>().object })
  return persistence as Required<Persistence>
}

describe('MongodbPersistence', () => {
  let client: MongoClient

  beforeAll(async () => {
    client = await new MongoClient(configuration.connection).connect()
    await client.db(configuration.databaseName).dropDatabase()
  })

  afterAll(async () => {
    await client.db(configuration.databaseName).dropDatabase()
    await client.close()
  })

  describe('when a message is parked and another is due at the latest time there is', () => {
    let listed: ParkedOutgoingMessage[]
    let replayed: string[]
    let removed: string[]

    beforeAll(async () => {
      const service = createSut()
      await service.provision({ workflows: [], dryRun: false })
      await service.storeOutgoingMessages([
        createMessage('parked', new Date(0)),
        createMessage('never-due', new Date(8.64e15))
      ])
      await service.claimDueOutgoingMessages({
        replies: false,
        limit: 1,
        leaseMs: 1,
        maxLeaseMs: 1
      })
      await service.recordRefusedOutgoingMessages(
        [
          {
            id: 'parked',
            attempts: 1,
            error: { name: '$name', message: '$message' }
          }
        ],
        1
      )
      await service.dispose({ signal: new AbortController().signal })

      // As `bus failed` does, it never initializes
      const sut = createSut()
      const ids = ['parked', 'never-due']
      listed = await sut.listParkedOutgoingMessages({ limit: 10 })
      replayed = await sut.replayParkedOutgoingMessages(ids)
      removed = await sut.removeParkedOutgoingMessages(ids)
      await sut.dispose({ signal: new AbortController().signal })
    })

    it('should list, replay and remove only what is parked, without being initialized', () => {
      expect(listed.map(({ id }) => id)).toEqual(['parked'])
      expect(replayed).toEqual(['parked'])
      expect(removed).toEqual([])
    })

    it('should keep the text of the error as it is', () => {
      expect(listed[0].error).toEqual({ name: '$name', message: '$message' })
    })
  })

  describe('when one of the refusals can not be recorded', () => {
    const ids = Array.from({ length: 200 }, (_, i) => `refused-${i}`)
    let error: unknown
    let parkedOnceRejected: number

    beforeAll(async () => {
      // With one connection, the updates run one after another, and the first fails
      const url = new URL(configuration.connection)
      url.searchParams.set('maxPoolSize', '1')
      const sut = createSut(url.href)
      await sut.provision({ workflows: [], dryRun: false })
      const all = ['fails', ...ids]
      await sut.storeOutgoingMessages(
        all.map(id => createMessage(id, new Date(0)))
      )
      await sut.claimDueOutgoingMessages({
        replies: false,
        limit: all.length,
        leaseMs: 60_000,
        maxLeaseMs: 60_000
      })
      const database = client.db(configuration.databaseName)
      const setValidator = async (validator: object) =>
        database.command({ collMod: 'outgoingmessages', validator })
      await setValidator({ _id: { $ne: 'fails' } })
      error = await sut
        .recordRefusedOutgoingMessages(
          all.map(id => ({
            id,
            attempts: 1,
            error: { name: 'MessageNotSendable', message: 'Too large' }
          })),
          1
        )
        .catch((e: unknown) => e)
      parkedOnceRejected = await database
        .collection('outgoingmessages')
        .countDocuments({ 'failure.parkedAt': { $exists: true } })
      await setValidator({})
      await sut.dispose({ signal: new AbortController().signal })
    })

    it('should reject once the others are parked', () => {
      expect(error).toBeInstanceOf(Error)
      expect(parkedOnceRejected).toEqual(ids.length)
    })
  })
})
