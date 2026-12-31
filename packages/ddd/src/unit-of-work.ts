import { IntegrationEvent } from './integration-event'
import { StoreContext } from './store-context'

/**
 * Where an aggregate is saved and its events are published, together. On `@node-ts/bus` it's the context of a handler or
 * of `bus.transaction()`, on a bus with `withOutbox()`.
 */
export interface UnitOfWork extends StoreContext {
  /**
   * Publishes an event if, and only if, the transaction is committed
   */
  publish(event: IntegrationEvent): Promise<void>

  /**
   * Has the message being handled retried, and what its handler did rolled back. A repository calls it before it throws
   * because it couldn't keep a change, so that the change isn't lost if the handler catches the error. The context of a
   * handler has it.
   */
  returnMessage?(): Promise<void>

  /**
   * Has the transaction rolled back, even if its work goes on and resolves. A repository calls it for the same reason where
   * there's no message to return: the context of `bus.transaction()` has it. One of the two is needed.
   * @param cause the error the repository is about to throw
   */
  failTransaction?(cause?: unknown): Promise<void>
}
