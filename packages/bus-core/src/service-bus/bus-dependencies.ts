import { MessageTypes } from '@node-ts/bus-messages'
import { ContainerAdapter } from '../container'
import { HandlerRegistry } from '../handler'
import { Serializer } from '../serialization'
import { CoreDependencies } from '../util'
import { SettledMessageReporter } from '../wide-events/settled-message-reporter'
import { WorkInProgress } from './work-in-progress'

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
  /**
   * Whether `withMessageTypes()` was called, even with no types. The compiler doesn't check what's registered after it,
   * so `initialize()` checks that everything handled has message types instead.
   */
  hasMessageTypes: boolean
  container: ContainerAdapter | undefined
  interruptSignals: NodeJS.Signals[]
  workInProgress: WorkInProgress
  settledMessages: SettledMessageReporter
}
