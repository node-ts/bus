import { MessageTypes } from '@node-ts/bus-messages'
import { ContainerAdapter } from '../container'
import { HandlerRegistry } from '../handler'
import { RunningHandlers } from '../handler/running-handlers'
import { Serializer } from '../serialization'
import { CoreDependencies } from '../util'

/**
 * What the parts of one bus share. Its transport only gets the `CoreDependencies`, and its persistence the
 * `PersistenceDependencies`.
 */
export interface BusDependencies extends CoreDependencies {
  handlerRegistry: HandlerRegistry
  serializer: Serializer
  /**
   * The message types the bus was configured with using `withMessageTypes()`, merged
   */
  messageTypes: MessageTypes
  container: ContainerAdapter | undefined
  interruptSignals: NodeJS.Signals[]
  runningHandlers: RunningHandlers
}
