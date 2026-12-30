import { MongodbPersistence } from '@node-ts/bus-mongodb'
import { silentLogger } from '@node-ts/bus-test'
import { subscribe } from 'node:diagnostics_channel'
import { once } from 'node:events'
import type { Socket } from 'node:net'
import { setImmediate } from 'node:timers/promises'

const { DATABASE_NAME, CONNECTION_STRING, CONNECTS_FOR } = process.env

/**
 * How long after the persistence is disposed the process may take to end: the `connectTimeoutMS` of the connection string,
 * and some more. Without that, it's 30 seconds.
 */
const MAX_MS = 5_000

const persistence = new MongodbPersistence({
  connection: CONNECTION_STRING!,
  databaseName: DATABASE_NAME!
})
persistence.prepare({ loggerFactory: () => silentLogger })
await persistence.initialize({ workflows: [], verifyResources: false })
if (CONNECTS_FOR === 'transaction') {
  // Closing the client aborts it, for which the driver connects once more
  const transaction = await persistence.beginTransaction()
  await transaction.recordIncomingMessage('connecting', String(process.pid))
}
process.send!('freeze')
await once(process, 'message')
process.disconnect()

// MongoDB doesn't answer the driver any more, which connects to it: for requests, or else to measure its latency
const connecting = new Promise<Socket>(resolve =>
  subscribe('net.client.socket', message =>
    resolve((message as { socket: Socket }).socket)
  )
)
if (CONNECTS_FOR !== 'latency') {
  // The first takes the connection that's there
  const length = CONNECTS_FOR === 'requests' ? 5 : 1
  void Promise.allSettled(
    Array.from({ length }, async () =>
      persistence.removeIncomingMessagesBefore(new Date(0), 1)
    )
  )
}
await once(await connecting, 'connect')
// The driver then sends its handshake
await setImmediate()

await persistence.dispose({ signal: AbortSignal.timeout(1_000) })
const disposedAt = performance.now()
process.once('exit', () => {
  process.exitCode = performance.now() - disposedAt < MAX_MS ? 0 : 1
})
