import type { Persistence } from '@node-ts/bus-core'
import { PostgresPersistence } from '@node-ts/bus-postgres'
import { env } from './env.js'

/**
 * Keeps the state of workflows, and messages to send later, in Postgres
 * @see https://node-ts.github.io/bus/persistence/postgres
 */
export const createPersistence = (): Persistence =>
  new PostgresPersistence({
    connection: { connectionString: env('DATABASE_URL') },
    schemaName: 'workflows'
  })
