import type { Transport } from '@node-ts/bus-core'
import { RabbitMqTransport } from '@node-ts/bus-rabbitmq'
import { env } from './env.js'

/**
 * Sends and receives messages with RabbitMQ
 * @see https://node-ts.github.io/bus/transports/rabbitmq
 */
export const createTransport = (): Transport =>
  new RabbitMqTransport({
    queueName: 'shipping',
    // Where messages go once they've failed too often
    deadLetterQueueName: 'shipping-dead-letter',
    connectionString: env('RABBITMQ_URL')
  })
