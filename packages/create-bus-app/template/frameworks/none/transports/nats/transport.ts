import type { Transport } from '@node-ts/bus-core'
import { NatsTransport } from '@node-ts/bus-nats'
import { env } from './env.js'

/**
 * Sends and receives messages with NATS JetStream
 * @see https://node-ts.github.io/bus/transports/nats
 */
export const createTransport = (): Transport =>
  new NatsTransport({
    queueName: 'my-service',
    connection: { servers: env('NATS_URL') }
  })
