import {
  Bus,
  BusInstance,
  defineSchedule,
  InMemoryQueue,
  Logger,
  Persistence,
  ResourcesNotProvisioned,
  Schedule
} from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import {
  createFrequentSchedule,
  createScheduledBus,
  recurringMessageTests,
  SentOccurrence
} from '@node-ts/bus-test'
import { EventEmitter, once } from 'node:events'
import { join } from 'node:path'
import { Mock } from 'typemoq'
import { MysqlPersistence } from './mysql-persistence'
import { createTestPool, mysqlUrl, queryRows } from './test/mysql-url'

const STORE_PREFIX = 'bus_schedules_test_'
const RUNTIME_USER = 'bus_runtime'

const createPersistence = (store: string, uri = mysqlUrl) =>
  new MysqlPersistence({
    connection: { uri },
    databaseName: `${STORE_PREFIX}${store}`
  })

describe('MysqlPersistence', () => {
  jest.setTimeout(60_000)

  const mysql = createTestPool()
  const dropDatabases = async () => {
    const databases = await queryRows<{ name: string }>(
      mysql,
      'select schema_name as name from information_schema.schemata where schema_name like ?',
      [`${STORE_PREFIX}%`]
    )
    for (const { name } of databases) {
      await mysql.query(`drop database \`${name}\``)
    }
    await mysql.query(`drop user if exists ${RUNTIME_USER}`)
  }

  beforeAll(dropDatabases)

  afterAll(async () => {
    await dropDatabases()
    await mysql.end()
  })

  recurringMessageTests(
    createPersistence,
    join(__dirname, 'test/scheduled-service.mts'),
    { MYSQL_TEST_URL: mysqlUrl, STORE_PREFIX }
  )

  describe('when a bus has a schedule', () => {
    const Nightly = defineCommand('@node-ts/bus-mysql/nightly')()
    const nightly = defineSchedule('nightly', {
      cron: '0 2 * * *',
      timeZone: 'UTC',
      send: () => Nightly()
    })
    const configure = (persistence: Persistence, ...schedules: Schedule[]) =>
      Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withInterruptSignals([])
        .withTransport(new InMemoryQueue())
        .withPersistence(persistence)
        .withSchedule(...schedules)
        .build()

    describe('and its table was not provisioned', () => {
      let error: unknown

      beforeAll(async () => {
        const before = configure(createPersistence('startup'))
        await before.provision()
        await before.dispose()
        const sut = configure(createPersistence('startup'), nightly)
        error = await sut.initialize().catch((e: unknown) => e)
        await sut.dispose()
      })

      it('should not initialize, and name the table', () => {
        expect(error).toBeInstanceOf(ResourcesNotProvisioned)
        expect((error as ResourcesNotProvisioned).missingResources).toContain(
          `MySQL table \`${STORE_PREFIX}startup\`.\`bus_workflow_bus_schedules\``
        )
      })
    })

    describe('and runs as a user of its own', () => {
      const url = new URL(mysqlUrl)
      url.username = RUNTIME_USER
      url.password = RUNTIME_USER
      let refusal: unknown
      let error: unknown
      let states: string[]

      const startAsUser = async () => {
        const sut = configure(createPersistence('user', url.href), nightly)
        const result = await sut
          .initialize()
          .then(async () => sut.start())
          .catch((e: unknown) => e)
        states.push(sut.state)
        await sut.dispose()
        return result
      }

      beforeAll(async () => {
        states = []
        const deployed = configure(createPersistence('user'), nightly)
        const [plan] = await deployed.provision()
        await deployed.dispose()
        await mysql.query(
          `create user ${RUNTIME_USER} identified by '${RUNTIME_USER}'`
        )
        const grants = (plan.runtimePermissions!.document as string[]).map(
          grant => grant.replace('<runtime_user>', RUNTIME_USER)
        )
        const isForSchedules = (grant: string) =>
          grant.includes('bus_workflow_bus_schedules')
        for (const grant of grants.filter(g => !isForSchedules(g))) {
          await mysql.query(grant)
        }
        refusal = await startAsUser()
        await mysql.query(grants.find(isForSchedules)!)
        error = await startAsUser()
      })

      it('should not start without the grant for the schedules', () => {
        expect(String(refusal)).toContain('bus_workflow_bus_schedules')
      })

      it('should start with those of the plan', () => {
        expect(error).toBeUndefined()
        expect(states).toEqual(['stopped', 'started'])
      })
    })

    describe('and middleware never returns while it sends', () => {
      const events = new EventEmitter()
      const sent: SentOccurrence[] = []
      let hanging: BusInstance
      let healthy: BusInstance
      let release: () => void
      let firstAfterMs: number

      beforeAll(async () => {
        const hang = new Promise<void>(resolve => {
          release = resolve
        })
        hanging = Bus.configure()
          .withLogger(() => Mock.ofType<Logger>().object)
          .withInterruptSignals([])
          .withTransport(new InMemoryQueue())
          .withPersistence(createPersistence('hang'))
          .withMiddleware({
            outgoing: async (_context, next) => {
              events.emit('hanging')
              await hang
              await next()
            }
          })
          .withSchedule(createFrequentSchedule(1_000))
          .build()
        await hanging.provision()
        await hanging.initialize()
        const isHanging = once(events, 'hanging')
        await hanging.start()
        await isHanging

        const hangingSince = Date.now()
        healthy = createScheduledBus(
          createPersistence('hang'),
          createFrequentSchedule(1_000),
          occurrence => {
            sent.push(occurrence)
            events.emit('sent')
          }
        )
        await healthy.initialize()
        const isSent = once(events, 'sent')
        await healthy.start()
        await isSent
        firstAfterMs = Date.now() - hangingSince
      })

      afterAll(async () => {
        release()
        await Promise.all([hanging.dispose(), healthy.dispose()])
      })

      it('should send from another instance once MySQL has ended the transaction', () => {
        // After 10 seconds, rather than never
        expect(firstAfterMs).toBeLessThan(14_000)
      })
    })
  })
})
