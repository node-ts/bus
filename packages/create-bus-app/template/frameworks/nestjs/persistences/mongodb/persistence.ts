import type { ConfigService } from '@nestjs/config'
import type { Persistence } from '@node-ts/bus-core'
import { MongodbPersistence } from '@node-ts/bus-mongodb'

/**
 * Keeps the state of workflows, and messages to send later, in MongoDB, which has to be a replica set
 * @see https://node-ts.github.io/bus/persistence/mongodb
 */
export const createPersistence = (config: ConfigService): Persistence =>
  new MongodbPersistence({
    connection: config.getOrThrow('MONGODB_URL'),
    databaseName: 'workflows'
  })
