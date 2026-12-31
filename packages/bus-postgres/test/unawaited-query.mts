/**
 * Handles a message once more after a first attempt that awaits two queries in the wrong order, in a process that nothing
 * but Node.js looks after, so an unhandled rejection ends it. Arguments: the database's URL, the schema, the query that's
 * awaited last and the one that's sent after it.
 */
import {
  Bus,
  deadLetter,
  handlerFor,
  InMemoryQueue,
  retry
} from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import { PostgresPersistence, postgresTransaction } from '@node-ts/bus-postgres'

const [url, name, first, second] = process.argv.slice(2)
const RunQueries = defineCommand('@node-ts/bus-postgres/run-queries')()

const queue = new InMemoryQueue({ receiveTimeoutMs: 100 })
let attempts = 0
const bus = Bus.configure()
  .withTransport(queue)
  .withPersistence(
    new PostgresPersistence({
      connection: { connectionString: url },
      schemaName: name
    })
  )
  .withOutbox()
  .withRecoverability(({ failedAttempts }) =>
    failedAttempts < 3 ? retry(0) : deadLetter()
  )
  .withHandler(
    handlerFor(RunQueries, async (_message, _attributes, ctx) => {
      if (++attempts === 1) {
        const client = postgresTransaction(ctx)
        const notAwaited = client.query(first)
        await client.query(second)
        await notAwaited
      }
    })
  )
  .withAutoProvision()
  .build()

await bus.initialize()
await bus.start()
await bus.send(RunQueries({}))
await queue.idle()
console.log(`Handled after ${attempts} attempts`)
await bus.dispose()
