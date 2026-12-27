import { LoggerFactory } from '../../logger'

/**
 * What a bus gives its persistence through `prepare()`
 */
export interface PersistenceDependencies {
  /**
   * Creates the persistence's logger, named after the package and component that logs
   * @example
   * dependencies.loggerFactory('@node-ts/bus-postgres:postgres-persistence')
   */
  loggerFactory: LoggerFactory
}
