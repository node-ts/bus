import type { ConfigService } from '@nestjs/config'
import type { Persistence } from '@node-ts/bus-core'
import { MysqlPersistence } from '@node-ts/bus-mysql'

/**
 * Keeps the state of workflows, and messages to send later, in MySQL
 * @see https://node-ts.github.io/bus/persistence/mysql
 */
export const createPersistence = (config: ConfigService): Persistence =>
  new MysqlPersistence({
    connection: { uri: config.getOrThrow('MYSQL_URL') },
    databaseName: 'workflows'
  })
