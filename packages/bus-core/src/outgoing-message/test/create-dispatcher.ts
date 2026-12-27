import { Mock } from 'typemoq'
import { Logger } from '../../logger'
import {
  DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS,
  OutgoingMessageDispatcher,
  OutgoingMessageDispatcherOptions,
  OutgoingMessageSender,
  OutgoingMessageStore,
  PeriodicTask
} from '../outgoing-message-dispatcher'

/**
 * What tests use of a dispatcher
 */
export type TestDispatcher = Pick<
  OutgoingMessageDispatcher,
  'start' | 'stop' | 'scheduled' | 'dispatchDueMessages' | 'paused'
>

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
}: TestDispatcherOptions): TestDispatcher =>
  new OutgoingMessageDispatcher(
    store,
    send,
    logger,
    replies,
    { ...DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS, ...options },
    periodicTask
  )
