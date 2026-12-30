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
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { join } from 'node:path'
import { createClient } from 'redis'
import { RedisTransport } from './redis-transport'

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6380'

// Every key this run makes starts with it, so the run only ever touches its own keys
const keyPrefix = `node-ts-bus-lease-test-${randomUUID()}`
const LEASE_MS = 1_000

describe('RedisTransport', () => {
  const redis = createClient({ url: redisUrl })

  const createTransport = (queueName: string) =>
    new RedisTransport({
      queueName,
      keyPrefix,
      connection: { url: redisUrl },
      visibilityTimeoutMs: LEASE_MS
    })

  const createBus = async (
    transport: RedisTransport,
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

  beforeAll(async () => {
    await redis.connect()
  })

  afterAll(async () => {
    const keys = await redis.keys(`${keyPrefix}:*`)
    if (keys.length) {
      await redis.unlink(keys)
    }
    await redis.close()
  })

  transportLeaseTests(
    createTransport,
    LEASE_MS,
    join(__dirname, 'test/crashing-service.mts'),
    {
      KEY_PREFIX: keyPrefix,
      CONNECTION_STRING: redisUrl,
      VISIBILITY_TIMEOUT_MS: String(LEASE_MS)
    }
  )

  describe('when a message has been returned', () => {
    const events = new EventEmitter()
    const sut = createTransport('lease-returned')
    let received: TransportMessage<unknown> | undefined
    let bus: BusInstance
    let isHeld: boolean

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
      isHeld = await sut.renewLease(received!)
    })

    afterAll(async () => bus.dispose())

    it('should answer a renewal that arrives late that it is not held', () => {
      expect(isHeld).toEqual(false)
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
})
