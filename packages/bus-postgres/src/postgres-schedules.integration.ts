import {
  Bus,
  BusInstance,
  defineSchedule,
  handlerFor,
  InMemoryQueue,
  Logger,
  Persistence,
  ProvisioningPlan,
  ResourcesNotProvisioned,
  Schedule,
  sleep
} from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import {
  createFrequentSchedule,
  createScheduledBus,
  recurringMessageTests,
  ScheduledTestCommand,
  SentOccurrence
} from '@node-ts/bus-test'
import { EventEmitter, once } from 'node:events'
import { join } from 'node:path'
import { Pool } from 'pg'
import { Mock } from 'typemoq'
import { PostgresPersistence } from './postgres-persistence'

const connectionString =
  process.env.POSTGRES_URL ||
  'postgres://postgres:password@localhost:6432/postgres'

const STORE_PREFIX = 'schedules_'
const RUNTIME_ROLE = 'bus_schedules_runtime'

const createPersistence = (store: string, url = connectionString) =>
  new PostgresPersistence({
    connection: { connectionString: url },
    schemaName: `${STORE_PREFIX}${store}`
  })

describe('PostgresPersistence', () => {
  jest.setTimeout(60_000)

  const postgres = new Pool({ connectionString })
  const dropRole = async () =>
    postgres.query(`do $$ begin
      if exists (select 1 from pg_roles where rolname = '${RUNTIME_ROLE}') then
        drop owned by ${RUNTIME_ROLE};
        drop role ${RUNTIME_ROLE};
      end if;
    end $$`)

  beforeAll(async () => {
    const { rows } = await postgres.query<{ nspname: string }>(
      'select nspname from pg_namespace where nspname like $1',
      [`${STORE_PREFIX}%`]
    )
    for (const { nspname } of rows) {
      await postgres.query(`drop schema "${nspname}" cascade`)
    }
    await dropRole()
  })

  afterAll(async () => {
    await dropRole()
    await postgres.end()
  })

  recurringMessageTests(
    createPersistence,
    join(__dirname, 'test/scheduled-service.mts'),
    { CONNECTION_STRING: connectionString, STORE_PREFIX }
  )

  describe('when a bus has a schedule', () => {
    const Nightly = defineCommand('@node-ts/bus-postgres/nightly')()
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
          `Postgres table "${STORE_PREFIX}startup"."bus_schedules"`
        )
      })
    })

    describe('and runs as a role of its own', () => {
      const url = new URL(connectionString)
      url.username = RUNTIME_ROLE
      url.password = RUNTIME_ROLE
      let plan: ProvisioningPlan
      let refusal: unknown
      let states: string[]

      const startAsRole = async () => {
        const sut = configure(createPersistence('role', url.href), nightly)
        await sut.initialize()
        const error = await sut.start().catch((e: unknown) => e)
        states.push(sut.state)
        await sut.dispose()
        return error
      }

      beforeAll(async () => {
        states = []
        const deployed = configure(createPersistence('role'), nightly)
        ;[plan] = await deployed.provision()
        await deployed.dispose()
        await postgres.query(
          `create role ${RUNTIME_ROLE} login password '${RUNTIME_ROLE}'`
        )
        const grants = (plan.runtimePermissions!.document as string[]).map(
          grant => grant.replace('<runtime_role>', RUNTIME_ROLE)
        )
        const isForSchedules = (grant: string) =>
          grant.includes('bus_schedules"')
        for (const grant of grants.filter(g => !isForSchedules(g))) {
          await postgres.query(grant)
        }
        refusal = await startAsRole()
        await postgres.query(grants.find(isForSchedules)!)
        refusal = [refusal, await startAsRole()]
      })

      it('should not start without the grant for the schedules', () => {
        const [without] = refusal as unknown[]
        expect(String(without)).toContain(
          'permission denied for table bus_schedules'
        )
      })

      it('should start with those of the plan', () => {
        expect(refusal).toEqual([expect.anything(), undefined])
        expect(states).toEqual(['stopped', 'started'])
      })
    })

    describe('and middleware never returns for one of two, on a pool of 3 clients', () => {
      const Hanging = defineCommand('@node-ts/bus-postgres/hanging')()
      const Work = defineCommand('@node-ts/bus-postgres/work')()
      // Longer than it takes to give up on two tries and to begin the third
      const RUN_FOR_MS = 40_000
      const events = new EventEmitter()
      const pool = new Pool({ connectionString, max: 3 })
      const hang = Promise.withResolvers<void>()
      let sut: BusInstance
      let numHanging = 0
      let numHeld: number

      beforeAll(async () => {
        // Postgres closes the connections of those that hang
        pool.on('error', () => undefined)
        sut = Bus.configure()
          .withLogger(() => Mock.ofType<Logger>().object)
          .withInterruptSignals([])
          .withTransport(new InMemoryQueue())
          .withPersistence(
            new PostgresPersistence(
              { connection: {}, schemaName: `${STORE_PREFIX}small_pool` },
              pool
            )
          )
          .withOutbox()
          .withMiddleware({
            outgoing: async ({ message }, next) => {
              if (message.$name === Hanging.NAME) {
                numHanging++
                await hang.promise
              }
              await next()
            }
          })
          .withHandler(
            handlerFor(Hanging, () => undefined),
            handlerFor(ScheduledTestCommand, () => void events.emit('sent')),
            handlerFor(Work, () => void events.emit('handled'))
          )
          .withSchedule(createFrequentSchedule(1_000), {
            ...defineSchedule('hanging', {
              every: 60_000,
              send: () => Hanging()
            }),
            every: 1_000
          })
          .build()
        await sut.provision()
        await sut.initialize()
        await sut.start()
        await sleep(RUN_FOR_MS)
        numHeld = pool.totalCount - pool.idleCount
      })

      afterAll(async () => {
        hang.resolve()
        // It ends the pool too
        await sut.dispose()
      })

      it('should give back the clients of those it gave up on', () => {
        expect(numHanging).toBeGreaterThanOrEqual(3)
        // Another may be sending or reading at that moment
        expect(numHeld).toBeLessThanOrEqual(2)
      })

      it('should still handle messages', async () => {
        const isHandled = once(events, 'handled')
        await sut.send(Work())
        await isHandled
      })

      it('should still send the other schedule', async () => {
        await once(events, 'sent')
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

      it('should send from another instance once Postgres has ended the transaction', () => {
        // After 10 seconds, rather than never
        expect(firstAfterMs).toBeLessThan(14_000)
      })
    })
  })
})
