import { PostgresPersistence } from '@node-ts/bus-postgres'
import { runScheduledService } from '@node-ts/bus-test'

await runScheduledService(
  new PostgresPersistence({
    connection: { connectionString: process.env.CONNECTION_STRING },
    schemaName: `${process.env.STORE_PREFIX}${process.env.STORE}`
  })
)
