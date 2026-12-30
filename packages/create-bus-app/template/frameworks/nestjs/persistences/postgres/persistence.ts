import type { ConfigService } from '@nestjs/config'
import type { Persistence } from '@node-ts/bus-core'
import { PostgresPersistence } from '@node-ts/bus-postgres'

/**
 * Keeps the state of workflows, and messages to send later, in Postgres
 * @see https://node-ts.github.io/bus/persistence/postgres
 */
export const createPersistence = (config: ConfigService): Persistence =>
  new PostgresPersistence({
    connection: { connectionString: config.getOrThrow('DATABASE_URL') },
    schemaName: 'workflows'
  })
