import { Message } from '@node-ts/bus-messages'

/**
 * Options for `Bus.configure().withUnhandledMessages()`
 */
export interface UnhandledMessagesOptions {
  /**
   * Which of the messages that the bus has no handler for to delete, rather than retry and then dead-letter: `true`
   * for all of them, `false` for none, or a function that's called with each one and returns `true` to delete it.
   *
   * The function gets anything the queue receives, so a message from another system may have no `$name`. It can't be
   * async: if it returns a promise or throws, the message is kept and goes to the recoverability policy.
   */
  discard: boolean | ((message: Partial<Message>) => boolean)
}
