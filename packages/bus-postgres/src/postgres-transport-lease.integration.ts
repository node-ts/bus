import {
  Bus,
  BusConfiguration,
  BusInstance,
  handlerFor,
  retry,
  sleep,
  TransportMessage
} from '@node-ts/bus-core'
import {
  CrashTestCommand,
  silentLogger,
  transportLeaseTests
} from '@node-ts/bus-test'
import { EventEmitter, once } from 'node:events'
import { join } from 'node:path'
import { Pool } from 'pg'
import { PostgresPersistence } from './postgres-persistence'
import { PostgresTransport } from './postgres-transport'
import { PostgresTransportMessage } from './postgres-transport-message'

const connectionString =
  process.env.POSTGRES_URL ||
  'postgres://postgres:password@localhost:6432/postgres'

const schemaName = 'transport_lease_tests'
const LEASE_MS = 1_000

describe('PostgresTransport', () => {
  const postgres = new Pool({ connectionString })

  const createTransport = (queueName: string) =>
    new PostgresTransport({
      queueName,
      schemaName,
      connection: { connectionString },
      visibilityTimeoutMs: LEASE_MS
    })

  const createBus = async (
    transport: PostgresTransport,
    configure: (configuration: BusConfiguration) => BusConfiguration
  ): Promise<BusInstance> => {
    const bus = configure(
      Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(transport)
        .withAutoProvision()
    ).build()
    await bus.initialize()
    await bus.start()
    return bus
  }

  beforeAll(async () =>
    postgres.query(`drop schema if exists "${schemaName}" cascade;`)
  )

  afterAll(async () => postgres.end())

  transportLeaseTests(
    createTransport,
    LEASE_MS,
    join(__dirname, 'test/crashing-service.mts'),
    {
      SCHEMA_NAME: schemaName,
      CONNECTION_STRING: connectionString,
      VISIBILITY_TIMEOUT_MS: String(LEASE_MS)
    }
  )

  describe('when a message has been returned', () => {
    const events = new EventEmitter()
    const sut = createTransport('lease-returned')
    let received: TransportMessage<unknown> | undefined
    let bus: BusInstance
    let isHeld: boolean
    let readableInMs: number

    beforeAll(async () => {
      bus = await createBus(sut, configuration =>
        configuration
          .withRecoverability(() => retry(60_000))
          .withMiddleware({
            incoming: async ({ transportMessage }) => {
              received = transportMessage
              events.emit('received')
              throw new Error('to return it')
            }
          })
          .withHandler(handlerFor(CrashTestCommand, () => undefined))
      )
      const receiving = once(events, 'received')
      await bus.send(CrashTestCommand({ value: 'returned' }))
      await receiving
      // Waits until it's settled
      await bus.stop()
      isHeld = await sut.renewLease(
        received as TransportMessage<PostgresTransportMessage>
      )
      const { rows } = await postgres.query(
        `select extract(epoch from visible_at - clock_timestamp()) * 1000 as ms
        from "${schemaName}".transport_messages where queue = 'lease-returned';`
      )
      readableInMs = Number((rows as { ms: string }[])[0].ms)
    })

    afterAll(async () => bus.dispose())

    it('should answer a renewal that arrives late that it is not held', () => {
      expect(isHeld).toEqual(false)
    })

    it('should keep its delay', () => {
      expect(readableInMs).toBeGreaterThan(50_000)
    })
  })

  describe('when a handler fails after its lease has ended, and nothing else reads the queue', () => {
    const events = new EventEmitter()
    const attempts: number[] = []
    let bus: BusInstance

    beforeAll(async () => {
      bus = await createBus(
        createTransport('lease-ended-alone'),
        configuration =>
          configuration
            .withMaxLeaseRenewal(0)
            .withRecoverability(() => retry(0))
            .withMiddleware({
              incoming: async ({ transportMessage }, next) => {
                attempts.push(transportMessage.failedAttempts)
                await next()
              }
            })
            .withHandler(
              handlerFor(CrashTestCommand, async () => {
                if (attempts.length > 1) {
                  events.emit('handled again')
                  return
                }
                await sleep(1.5 * LEASE_MS)
                throw new Error('too late')
              })
            )
      )
      const again = once(events, 'handled again')
      await bus.send(CrashTestCommand({ value: 'late' }))
      await again
    })

    afterAll(async () => bus.dispose())

    it('should still count its failed attempt', () => {
      expect(attempts).toEqual([0, 1])
    })
  })

  describe('when a message is delivered twice on a bus with an outbox, since its lease ended', () => {
    const events = new EventEmitter()
    let deliveries = 0
    let handled = 0
    let bus: BusInstance

    beforeAll(async () => {
      const deliveredAgain = once(events, 'delivered again')
      bus = await createBus(createTransport('lease-outbox'), configuration =>
        configuration
          .withMaxLeaseRenewal(0)
          .withConcurrency(2)
          .withPersistence(
            new PostgresPersistence({
              schemaName: `${schemaName}_outbox`,
              connection: { connectionString }
            })
          )
          .withOutbox()
          .withMiddleware({
            incoming: async (_context, next) => {
              if (++deliveries === 2) {
                events.emit('delivered again')
              }
              await next()
            }
          })
          .withHandler(
            handlerFor(CrashTestCommand, async () => {
              handled++
              await deliveredAgain
            })
          )
      )
      await bus.send(CrashTestCommand({ value: 'outbox' }))
      await deliveredAgain
      // Waits for both to be settled
      await bus.stop()
    })

    afterAll(async () => {
      await bus.dispose()
      await postgres.query(
        `drop schema if exists "${schemaName}_outbox" cascade;`
      )
    })

    it('should run the handler once', () => {
      expect(deliveries).toEqual(2)
      expect(handled).toEqual(1)
    })
  })
})
