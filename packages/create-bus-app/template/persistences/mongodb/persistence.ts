import type { Persistence } from '@node-ts/bus-core'
import { MongodbPersistence } from '@node-ts/bus-mongodb'
import { env } from './env.js'

/**
 * Keeps the state of workflows, and messages to send later, in MongoDB, which has to be a replica set
 * @see https://node-ts.github.io/bus/persistence/mongodb
 */
export const createPersistence = (): Persistence =>
  new MongodbPersistence({
    connection: env('MONGODB_URL'),
    databaseName: 'workflows'
  })
