import { LoggerFactory } from '../logger'
import { MessageSerializer } from '../serialization'

/**
 * What a bus gives its transport and persistence through `prepare()`
 */
export interface CoreDependencies {
  /**
   * Creates the adapter's logger, named after the package and component that logs
   * @example
   * coreDependencies.loggerFactory('@node-ts/bus-sqs:sqs-transport')
   */
  loggerFactory: LoggerFactory

  /**
   * Writes and reads messages with the serializer and message types of the bus, so that dates and classes in them are
   * restored
   */
  messageSerializer: MessageSerializer
}
