import { AsyncLocalStorage } from '../util/node-builtins'

type Context = {
  /**
   * Flags that the application has requested that the current message be
   * returned to the queue for retry.
   */
  messageReturnedToQueue: boolean

  /**
   * Flags that the application has requested that the current message be
   * moved to the dead letter queue without retrying.
   */
  messageFailed: boolean
  /**
   * Flags that the message's transaction was committed with its inbox record, on a bus configured with
   * `withOutbox()`, so its work is kept and a copy with the same `messageId` is skipped as already handled
   */
  inboxRecordCommitted?: boolean
  /**
   * Flags that what the message's handlers saved and sent is being kept, or has been, so the message is settled even if
   * the bus is disposed without waiting for that
   */
  hasFlushBegun?: boolean
}

interface Store {
  message: Context
}

/**
 * An internal context that tracks calls within handlers to .returnMessage() and .failMessage(). Each bus has its
 * own. The bus settles the message once handling finishes, so each message is deleted, returned or dead-lettered
 * exactly once.
 */
export class MessageLifecycleContext {
  private readonly storage = new AsyncLocalStorage<Store>()

  /**
   * Fetch the message context for the current async stack
   * @returns The lifecycle context, or `undefined` outside of a message lifecycle context
   */
  get(): Context {
    return this.storage.getStore()?.message as Context
  }

  /**
   * Set the message context for the current async stack. Does nothing outside of a message lifecycle context.
   * @param message The lifecycle context to set
   */
  set(message: Context): void {
    const store = this.storage.getStore()
    if (store) {
      store.message = message
    }
  }

  /**
   * Reads the lifecycle context of the message being handled now, even when it's called later from elsewhere. The
   * context is replaced on each `set()`, so the reader sees every change made while handling that message.
   * @returns a function that returns that message's lifecycle context, or `undefined` if no message is being handled
   */
  bindToCurrent(): () => Context | undefined {
    const store = this.storage.getStore()
    return () => store?.message
  }

  /**
   * Notes that what the handlers of the message being handled saved and sent begins to be kept
   */
  noteFlushBegan(): void {
    this.set({ ...this.get(), hasFlushBegun: true })
  }

  /**
   * Whether the message being handled in the current async stack has been failed with `failMessage()` or returned
   * with `returnMessage()`
   * @returns true if either was called, or false outside of a message lifecycle context
   */
  isFailedOrReturned(): boolean {
    const context = this.storage.getStore()?.message
    return (
      !!context && (context.messageFailed || context.messageReturnedToQueue)
    )
  }

  /**
   * Start and run a new async context
   * @param context The lifecycle context to make available to the async stack of `fn`
   * @param fn The function to run within the new context
   * @returns The result of `fn`
   */
  run<T>(context: Context, fn: () => T | Promise<T>): T | Promise<T> {
    return this.storage.run({ message: context }, fn)
  }
}
