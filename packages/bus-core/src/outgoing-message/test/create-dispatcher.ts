import { Mock } from 'typemoq'
import { Logger } from '../../logger'
import { OutgoingMessageDispatcher } from '../outgoing-message-dispatcher'
import {
  DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS,
  OutgoingMessageDispatcherOptions
} from '../outgoing-message-dispatcher-options'
import { OutgoingMessageStore } from '../outgoing-message-store'
import { ParkingStore } from '../parking-store'
import { RefusalRecorder } from '../refusal-recorder'
import { ReplyDispatcher } from '../reply-dispatcher'
import { ScheduledMessageDispatcher } from '../scheduled-message-dispatcher'
import { OutgoingMessageSender } from '../stored-message-sender'

/**
 * What tests use of a dispatcher
 */
export interface TestDispatcher extends OutgoingMessageDispatcher {
  /**
   * Whether sending is paused, going by what it logged
   */
  readonly paused: boolean
}

export interface TestDispatcherOptions {
  store: OutgoingMessageStore
  send: OutgoingMessageSender
  /**
   * @default a logger that's silent
   */
  logger?: Logger
  /**
   * Whether it sends the stored replies, rather than the sends and publishes
   * @default false
   */
  replies?: boolean
  /**
   * Options that differ from the defaults
   */
  options?: Partial<OutgoingMessageDispatcherOptions>
  /**
   * How many refusals park a message, if the store parks them
   */
  parkAfterRefusals?: number
}

/**
 * Creates a dispatcher of stored messages
 */
export const createDispatcher = ({
  store,
  send,
  logger = Mock.ofType<Logger>().object,
  replies = false,
  options,
  parkAfterRefusals
}: TestDispatcherOptions): TestDispatcher => {
  let paused = false
  const observedLogger: Logger = {
    debug: (message, meta) => logger.debug(message, meta),
    trace: (message, meta) => logger.trace(message, meta),
    info: (message, meta) => {
      if (message.startsWith('Resumed sending')) {
        paused = false
      }
      logger.info(message, meta)
    },
    warn: (message, meta) => {
      if (message.startsWith('Paused sending')) {
        paused = true
      }
      logger.warn(message, meta)
    },
    error: (message, meta) => logger.error(message, meta),
    fatal: (message, meta) => logger.fatal(message, meta)
  }
  const Dispatcher = replies ? ReplyDispatcher : ScheduledMessageDispatcher
  const dispatcherOptions = {
    ...DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS,
    ...options
  }
  const dispatcher = new Dispatcher(
    store,
    send,
    observedLogger,
    dispatcherOptions,
    parkAfterRefusals === undefined
      ? undefined
      : new RefusalRecorder(
          store as OutgoingMessageStore & ParkingStore,
          parkAfterRefusals,
          observedLogger,
          dispatcherOptions.errorLogIntervalMs
        )
  )
  return {
    start: () => dispatcher.start(),
    stop: async () => dispatcher.stop(),
    scheduled: dueAt => dispatcher.scheduled(dueAt),
    dispatchDueMessages: async () => dispatcher.dispatchDueMessages(),
    get paused() {
      return paused
    }
  }
}
