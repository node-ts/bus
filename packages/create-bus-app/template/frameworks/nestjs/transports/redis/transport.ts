import type { ConfigService } from '@nestjs/config'
import type { Transport } from '@node-ts/bus-core'
import { RedisTransport } from '@node-ts/bus-redis'

/**
 * Sends and receives messages with Redis Streams, on Redis or Valkey
 * @see https://node-ts.github.io/bus/transports/redis
 */
export const createTransport = (config: ConfigService): Transport =>
  new RedisTransport({
    queueName: 'my-service',
    connection: { url: config.getOrThrow('REDIS_URL') }
  })
