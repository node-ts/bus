import { MongodbPersistence } from '@node-ts/bus-mongodb'
import { silentLogger } from '@node-ts/bus-test'
import { MongoClient } from 'mongodb'
import { once } from 'node:events'

const { DATABASE_NAME, CONNECTION_STRING } = process.env

/**
 * How long after the persistence is disposed the process may take to end
 */
const MAX_MS = 5_000

// MongoDB stops answering while the driver connects to it: for these requests, and to measure its latency
const client = new MongoClient(CONNECTION_STRING!)
const streaming = new Promise<void>(resolve =>
  client.on('serverHeartbeatStarted', ({ awaited }) => awaited && resolve())
)
const persistence = new MongodbPersistence(
  { connection: CONNECTION_STRING!, databaseName: DATABASE_NAME! },
  client
)
persistence.prepare({ loggerFactory: () => silentLogger })
await persistence.initialize({ workflows: [], verifyResources: false })
await streaming
process.send!('freeze')
await once(process, 'message')
process.disconnect()
const connecting = once(client, 'connectionCreated')
void Promise.allSettled(
  Array.from({ length: 5 }, async () =>
    persistence.removeIncomingMessagesBefore(new Date(0), 1)
  )
)
await connecting

await persistence.dispose({ signal: AbortSignal.timeout(1_000) })
const disposedAt = performance.now()
process.once('exit', () => {
  process.exitCode = performance.now() - disposedAt < MAX_MS ? 0 : 1
})
