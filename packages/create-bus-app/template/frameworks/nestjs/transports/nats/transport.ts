import type { ConfigService } from '@nestjs/config'
import type { Transport } from '@node-ts/bus-core'
import { NatsTransport } from '@node-ts/bus-nats'

/**
 * Sends and receives messages with NATS JetStream
 * @see https://node-ts.github.io/bus/transports/nats
 */
export const createTransport = (config: ConfigService): Transport =>
  new NatsTransport({
    queueName: 'my-service',
    connection: { servers: config.getOrThrow('NATS_URL') }
  })
