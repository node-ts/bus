import { transportConnectionTests } from '@node-ts/bus-test'
import { randomUUID } from 'node:crypto'
import { createClient } from 'redis'
import { RedisTransport } from './redis-transport'

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6380'
const { hostname, port } = new URL(redisUrl)

// Every key this run makes starts with it, so the run only ever touches its own keys
const keyPrefix = `node-ts-bus-connection-test-${randomUUID()}`

describe('RedisTransport', () => {
  afterAll(async () => {
    const redis = await createClient({ url: redisUrl }).connect()
    const keys = await redis.keys(`${keyPrefix}:*`)
    if (keys.length) {
      await redis.unlink(keys)
    }
    await redis.close()
  })

  transportConnectionTests(
    { host: hostname, port: Number(port || 6379) },
    server => {
      const url = new URL(redisUrl)
      url.hostname = server.host
      url.port = String(server.port)
      return new RedisTransport({
        queueName: '@node-ts/bus-redis-connection-test',
        keyPrefix,
        visibilityTimeoutMs: 3_000,
        connection: { url: url.toString() }
      })
    },
    { keepsConnecting: true, countsAbandonedDeliveries: true }
  )
})
