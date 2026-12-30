import { MongodbPersistence } from '@node-ts/bus-mongodb'
import { runScheduledService } from '@node-ts/bus-test'

await runScheduledService(
  new MongodbPersistence({
    connection: process.env.CONNECTION_STRING!,
    databaseName: `${process.env.STORE_PREFIX}${process.env.STORE}`
  })
)
