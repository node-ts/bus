import { Bus, BusInstance, FAILURE_HEADER, handlerFor } from '@node-ts/bus-core'
import {
  DeadLetterTestEvent,
  deadLetterTests,
  silentLogger
} from '@node-ts/bus-test'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createClient } from 'redis'
import { RedisDeadLettersForbidden } from './error'
import { RedisTransport } from './redis-transport'
import { RedisTransportMessage } from './redis-transport-message'

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6380'

// Every key this run makes starts with it, so the run only ever touches its own keys
const keyPrefix = `node-ts-bus-dead-letter-test-${randomUUID()}`

describe('RedisTransport dead letters', () => {
  const redis = createClient({ url: redisUrl })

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

  deadLetterTests(
    queueName =>
      new RedisTransport({
        queueName,
        keyPrefix,
        connection: { url: redisUrl }
      }),
    {
      isShared: false,
      deleteQueue: async queueName => {
        await redis.unlink(`${keyPrefix}:{${queueName}}:queue`)
      },
      readHeaders: ({ raw }) => (raw as RedisTransportMessage).headers,
      interruptedReplay: {
        script: join(__dirname, 'test/interrupted-replay.mts'),
        env: { KEY_PREFIX: keyPrefix, CONNECTION_STRING: redisUrl }
      }
    }
  )

  describe('when the user is only allowed a part of it', () => {
    const username = `bus-dead-letters-${randomUUID()}`
    const queueName = 'bus-test-restricted'
    const queueKey = `${keyPrefix}:{${queueName}}:queue`
    const deadLetterKey = `${keyPrefix}:{${queueName}}:dead-letter`
    let sut: BusInstance

    const allow = async (...rules: string[]) =>
      redis.sendCommand([
        'ACL',
        'SETUSER',
        username,
        'reset',
        'on',
        '>password',
        `~${keyPrefix}:*`,
        ...rules
      ])

    beforeAll(async () => {
      await redis.xAdd(queueKey, '*', { body: '{}' })
      await redis.xAdd(deadLetterKey, '*', {
        body: JSON.stringify(DeadLetterTestEvent({ value: 'restricted' })),
        attributes: JSON.stringify({ messageId: 'restricted' }),
        headers: '{}',
        [FAILURE_HEADER]: '{}'
      })
      const url = new URL(redisUrl)
      url.username = username
      url.password = 'password'
      sut = Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(
          new RedisTransport({
            queueName,
            keyPrefix,
            connection: { url: url.toString() }
          })
        )
        .withHandler(handlerFor(DeadLetterTestEvent, () => undefined))
        .build()
    })

    afterAll(async () => {
      await sut.dispose()
      await redis.sendCommand(['ACL', 'DELUSER', username])
    })

    it('should name what is missing to list them', async () => {
      await allow('+ping', '+xadd', '+xdel', '+eval', '+evalsha')
      const listing = sut.listDeadLetters()
      await expect(listing).rejects.toThrow(RedisDeadLettersForbidden)
      await expect(listing).rejects.toMatchObject({
        message: expect.stringContaining('xrevrange'),
        help: expect.stringContaining('+xrange +xrevrange')
      })
    })

    it('should not add a copy when it cannot remove the dead letter', async () => {
      await allow(
        '+ping',
        '+xadd',
        '+xrange',
        '+xrevrange',
        '+eval',
        '+evalsha'
      )
      const {
        deadLetters: [{ id }]
      } = await sut.listDeadLetters()
      await expect(sut.replayDeadLetters({ ids: [id] })).rejects.toThrow(/xdel/)
      expect(await redis.xLen(queueKey)).toEqual(1)
      expect(await redis.xLen(deadLetterKey)).toEqual(1)
    })
  })

  describe('when there are more than it reads at once', () => {
    const queueName = 'bus-test-pages'
    const deadLetterKey = `${keyPrefix}:{${queueName}}:dead-letter`
    const COUNT = 1_001
    let sut: BusInstance

    const add = async (value: string) =>
      redis.xAdd(deadLetterKey, '*', {
        body: JSON.stringify(DeadLetterTestEvent({ value })),
        attributes: JSON.stringify({ messageId: value }),
        headers: '{}'
      })

    beforeAll(async () => {
      await Promise.all(
        Array.from({ length: COUNT }, async (_, i) => add(`m-${i}`))
      )
      sut = Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(
          new RedisTransport({
            queueName,
            keyPrefix,
            connection: { url: redisUrl }
          })
        )
        .withHandler(handlerFor(DeadLetterTestEvent, () => undefined))
        .build()
    })

    afterAll(async () => sut.dispose())

    it('should list each one once', async () => {
      const { deadLetters, more } = await sut.listDeadLetters({ limit: 2_000 })
      expect(
        new Set(deadLetters.map(({ messageId }) => messageId)).size
      ).toEqual(COUNT)
      expect(deadLetters).toHaveLength(COUNT)
      expect(more).toEqual(false)
    })

    it('should end while more keep arriving', async () => {
      const transport = new RedisTransport({
        queueName,
        keyPrefix,
        connection: { url: redisUrl }
      })
      await Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(transport)
        .build()
        .dispose()
      await transport.connect()
      let read = 0
      for await (const _ of transport.deadLetters.read({})) {
        read++
        await add(`new-${read}`)
      }
      await transport.dispose()
      expect(read).toEqual(COUNT)
    })
  })
})
