import type { Transport } from '@node-ts/bus-core'
import { RedisTransport } from '@node-ts/bus-redis'
import { env } from './env.js'

/**
 * Sends and receives messages with Redis Streams, on Redis or Valkey
 * @see https://node-ts.github.io/bus/transports/redis
 */
export const createTransport = (): Transport =>
  new RedisTransport({
    queueName: 'my-service',
    connection: { url: env('REDIS_URL') }
  })
