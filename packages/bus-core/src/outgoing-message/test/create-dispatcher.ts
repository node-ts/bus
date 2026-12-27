import { Mock } from 'typemoq'
import { Logger } from '../../logger'
import { PeriodicTask, PeriodicTaskRunner } from '../../util/periodic-task'
import {
  DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS,
  OutgoingMessageDispatcher,
  OutgoingMessageDispatcherOptions,
  OutgoingMessageSender,
  OutgoingMessageStore
} from '../outgoing-message-dispatcher'
import { ReplyDispatcher } from '../reply-dispatcher'
import { ScheduledMessageDispatcher } from '../scheduled-message-dispatcher'

/**
 * What tests use of a dispatcher
 */
export type TestDispatcher = OutgoingMessageDispatcher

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
   * Upkeep of the store to run while the dispatcher does
   */
  periodicTask?: PeriodicTask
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
  periodicTask
}: TestDispatcherOptions): TestDispatcher => {
  const Dispatcher = replies ? ReplyDispatcher : ScheduledMessageDispatcher
  const dispatcher = new Dispatcher(store, send, logger, {
    ...DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS,
    ...options
  })
  if (!periodicTask) {
    return dispatcher
  }
  const runner = new PeriodicTaskRunner(periodicTask, logger)
  return {
    start: () => {
      dispatcher.start()
      runner.start()
    },
    stop: async () => {
      await Promise.all([dispatcher.stop(), runner.stop()])
    },
    scheduled: dueAt => dispatcher.scheduled(dueAt),
    dispatchDueMessages: async () => dispatcher.dispatchDueMessages(),
    get paused() {
      return dispatcher.paused
    }
  }
}
