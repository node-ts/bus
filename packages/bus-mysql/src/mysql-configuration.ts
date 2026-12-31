import { PoolOptions } from 'mysql2/promise'

/**
 * Where `MysqlPersistence` stores what it keeps
 */
export interface MysqlConfiguration {
  /**
   * The settings of the connection pool, as `mysql2` takes them, such as `uri`, or `host`, `user` and `password`. TCP
   * keepalive is on, with a delay of 10 seconds, unless `enableKeepAlive` and `keepAliveInitialDelay` say otherwise. The
   * `charset` has to be `utf8mb4`, which is the default.
   */
  connection: PoolOptions

  /**
   * The database to keep the tables in, which provisioning creates if it doesn't exist. It can be the application's own:
   * the names of the tables all start with `bus_`. A handler can write to any database of the same server in the
   * transaction.
   */
  databaseName: string
}
