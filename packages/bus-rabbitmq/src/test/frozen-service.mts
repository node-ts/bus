import { RabbitMqTransport } from '@node-ts/bus-rabbitmq'
import { silentLogger } from '@node-ts/bus-test'
import { once } from 'node:events'

const { QUEUE_NAME, CONNECTION_STRING } = process.env

/**
 * How long after the transport is disposed the process may take to end, which is less than it waits for RabbitMQ
 */
const MAX_MS = 2_000

const transport = new RabbitMqTransport({
  queueName: QUEUE_NAME!,
  connectionString: CONNECTION_STRING!
})
transport.prepare({
  loggerFactory: () => silentLogger,
  messageSerializer: {
    serialize: message => JSON.stringify(message),
    deserialize: body => JSON.parse(body)
  }
})
await transport.connect({ concurrency: 1 })
process.send!('freeze')
await once(process, 'message')
process.disconnect()

// RabbitMQ doesn't answer that its channels and connection are closed
await transport.dispose({ signal: AbortSignal.timeout(100) })
const disposedAt = performance.now()
process.once('exit', () => {
  process.exitCode = performance.now() - disposedAt < MAX_MS ? 0 : 1
})
