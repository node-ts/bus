import { FAILURE_HEADER, fromFailureHeader } from '@node-ts/bus-core'
import { Message, MessageAttributes } from '@node-ts/bus-messages'
import { transportCrashTests } from '@node-ts/bus-test'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createClient } from 'redis'
import { RedisTransport } from './redis-transport'

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6380'

// Every key this run makes starts with it, so the run only ever touches its own keys
const keyPrefix = `node-ts-bus-crash-test-${randomUUID()}`

describe('RedisTransport', () => {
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

  transportCrashTests(
    queueName =>
      new RedisTransport({
        queueName,
        keyPrefix,
        connection: { url: redisUrl },
        visibilityTimeoutMs: 3_000
      }),
    join(__dirname, 'test/crashing-service.mts'),
    { KEY_PREFIX: keyPrefix, CONNECTION_STRING: redisUrl },
    async queueName => {
      const key = `${keyPrefix}:{${queueName}}:dead-letter`
      while (true) {
        const entries = (await redis.xRange(key, '-', '+')) ?? []
        if (entries.length) {
          await redis.xDel(
            key,
            entries.map(({ id }) => id)
          )
          return entries.map(({ message: fields }) => ({
            message: JSON.parse(fields.body) as Message,
            attributes: JSON.parse(fields.attributes) as MessageAttributes,
            headers: JSON.parse(fields.headers) as Record<string, unknown>,
            failure: fromFailureHeader(fields[FAILURE_HEADER])
          }))
        }
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    }
  )
})
