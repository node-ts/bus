import { PoolConfig } from 'pg'

/**
 * Provides configuration for creating and configuring a postgres pool
 */
export interface PostgresConfiguration {
  /**
   * Connection pool settings for the application to connect to the postgres instance. TCP keepalive is on, with a delay
   * of 10 seconds, unless `keepAlive` and `keepAliveInitialDelayMillis` say otherwise.
   */
  connection: PoolConfig

  /**
   * The schema name to create workflow tables under. This can be the 'public' default from postgres,
   * but it's recommended to use 'workflows' or something similar to group all workflow concerns in
   * the one place. This schema will be created if it doesn't already exist.
   */
  schemaName: string
}
