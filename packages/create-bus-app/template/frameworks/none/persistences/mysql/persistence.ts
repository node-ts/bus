import type { Persistence } from '@node-ts/bus-core'
import { MysqlPersistence } from '@node-ts/bus-mysql'
import { env } from './env.js'

/**
 * Keeps the state of workflows, and messages to send later, in MySQL
 * @see https://node-ts.github.io/bus/persistence/mysql
 */
export const createPersistence = (): Persistence =>
  new MysqlPersistence({
    connection: { uri: env('MYSQL_URL') },
    databaseName: 'workflows'
  })
