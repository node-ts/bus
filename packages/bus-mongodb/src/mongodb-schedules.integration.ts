import {
  Bus,
  BusInstance,
  defineSchedule,
  InMemoryQueue,
  Logger,
  ResourcesNotProvisioned
} from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import {
  createFrequentSchedule,
  recurringMessageTests,
  ScheduledTestQueue
} from '@node-ts/bus-test'
import { MongoClient } from 'mongodb'
import { join } from 'node:path'
import { Mock } from 'typemoq'
import { MongodbPersistence } from './mongodb-persistence'

const connection =
  process.env.MONGODB_URL ||
  'mongodb://localhost:27017/workflows?directConnection=true'

const STORE_PREFIX = 'schedules_'

/**
 * How long MongoDB keeps the transaction of a process that was killed, 60 seconds by default, and how much later it ends it
 */
const TRANSACTION_LIFETIME_S = 5
const EXPIRY_MARGIN_MS = 6_000

const createPersistence = (store: string) =>
  new MongodbPersistence({
    connection,
    databaseName: `${STORE_PREFIX}${store}`
  })

describe('MongodbPersistence', () => {
  jest.setTimeout(60_000)

  const client = new MongoClient(connection)
  let lifetime: number

  const setTransactionLifetime = async (seconds: number): Promise<number> => {
    const { was } = await client.db('admin').command({
      setParameter: 1,
      transactionLifetimeLimitSeconds: seconds
    })
    return was as number
  }

  const dropStores = async () => {
    const { databases } = await client.db().admin().listDatabases()
    for (const { name } of databases) {
      if (name.startsWith(STORE_PREFIX)) {
        await client.db(name).dropDatabase()
      }
    }
  }

  beforeAll(async () => {
    lifetime = await setTransactionLifetime(TRANSACTION_LIFETIME_S)
    await dropStores()
  })

  afterAll(async () => {
    await setTransactionLifetime(lifetime)
    await dropStores()
    await client.close()
  })

  recurringMessageTests(
    createPersistence,
    join(__dirname, 'test/scheduled-service.mts'),
    { CONNECTION_STRING: connection, STORE_PREFIX },
    TRANSACTION_LIFETIME_S * 1_000 + EXPIRY_MARGIN_MS
  )

  describe('when middleware never returns for a time of a schedule', () => {
    const hang = Promise.withResolvers<void>()
    let sut: BusInstance
    let sentAfterMs: number

    beforeAll(async () => {
      // Long enough that MongoDB doesn't end the transaction itself
      await setTransactionLifetime(60)
      let hangingSince: number | undefined
      const { promise: isSent, resolve } = Promise.withResolvers<void>()
      sut = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withInterruptSignals([])
        .withTransport(new ScheduledTestQueue(() => resolve()))
        .withPersistence(createPersistence('hang'))
        .withMiddleware({
          outgoing: async (_context, next) => {
            if (hangingSince === undefined) {
              hangingSince = Date.now()
              await hang.promise
            }
            await next()
          }
        })
        .withSchedule(createFrequentSchedule(1_000))
        .build()
      await sut.provision()
      await sut.initialize()
      await sut.start()
      await isSent
      sentAfterMs = Date.now() - hangingSince!
    })

    afterAll(async () => {
      hang.resolve()
      await sut.dispose()
      await setTransactionLifetime(TRANSACTION_LIFETIME_S)
    })

    it('should end its transaction, and send the next', () => {
      expect(sentAfterMs).toBeLessThan(25_000)
    })
  })

  describe('when a bus has a schedule, and its collection was not provisioned', () => {
    const Nightly = defineCommand('@node-ts/bus-mongodb/nightly')()
    let error: unknown

    beforeAll(async () => {
      const configure = () =>
        Bus.configure()
          .withLogger(() => Mock.ofType<Logger>().object)
          .withInterruptSignals([])
          .withTransport(new InMemoryQueue())
          .withPersistence(createPersistence('startup'))
      const before = configure().build()
      await before.provision()
      await before.dispose()
      const sut = configure()
        .withSchedule(
          defineSchedule('nightly', {
            cron: '0 2 * * *',
            timeZone: 'UTC',
            send: () => Nightly()
          })
        )
        .build()
      error = await sut.initialize().catch((e: unknown) => e)
      await sut.dispose()
    })

    it('should not initialize, and name the collection', () => {
      expect(error).toBeInstanceOf(ResourcesNotProvisioned)
      expect(
        (error as ResourcesNotProvisioned).missingResources.join()
      ).toContain('bus_schedules')
    })
  })
})
